/** Workflows for the tests of the workers. They write what happens to the file `log`. */
import { type Duration, Effect, Schema } from "effect";
import { type Prompt, Tool, Toolkit } from "effect/ai";
import { DurableClock, Workflow } from "effect/workflow";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import * as Agent from "../agent/agent.ts";
import { fakeReply, makeFakeModels } from "../agent/fake-models.ts";
import { Models } from "../agent/models.ts";
import { type ChildRun, startRun, waitForAnyRun } from "../child-runs.ts";
import { isDrainRequested } from "../drain.ts";
import { ProcessWorker, ProcessWorkerId } from "../process-worker-service.ts";
import { showWidget } from "../show-widget.ts";
import { RunVms } from "../vm/run-vms.ts";
import * as Widget from "../widget.ts";
import {
  type DefinedWorkflow,
  defineWorkflow,
  step,
  waitForApproval,
} from "../workflow.ts";

export const TestInput = Schema.Struct({
  log: Schema.String,

  /** Stops one worker of the run at one of its writes. */
  kill: Schema.optionalKey(
    Schema.Struct({
      worker: Schema.Finite,
      write: Schema.Finite,
      when: Schema.Literals(["before", "after"]),
    }),
  ),

  /** Stops the first worker of `UseAgent` that reaches this point. */
  crash: Schema.optionalKey(
    Schema.Literals(["request", "read", "send", "put"]),
  ),
});
export type TestInput = typeof TestInput.Type;

const sameWork = ({ log }: TestInput) => log;

const VmAnswer = Schema.Struct({
  restarted: Schema.Boolean,
  output: Schema.String,
});
const RestartAnswer = Schema.Struct({ restarted: Schema.Boolean });
const BashAnswer = Schema.Struct({
  isFailure: Schema.Boolean,
  result: Schema.Json,
});
const SentAnswer = Schema.Struct({
  isFailure: Schema.Boolean,
  result: Schema.String,
});
const WorkerAnswer = Schema.Struct({ worker: ProcessWorkerId });

/** The lines of the file `log`. */
export const readLog = (log: string) =>
  existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];

export const write = (log: string, line: string) =>
  appendFileSync(log, `${line}\n`);

const add = (log: string, name: string, value: number) =>
  step({
    name,
    success: Schema.Finite,
    execute: Effect.gen(function* () {
      write(log, `ran ${name}`);
      yield* Effect.sleep("5 millis");

      return value;
    }),
  });

const crash = step({
  name: "crash",
  execute: Effect.sync(() => process.exit(1)),
});

const senderTools = [
  Tool.make("read", { success: Schema.String }).annotate(Tool.Readonly, true),
  Tool.make("send", { success: Schema.String }),
  Tool.make("put", { success: Schema.String }).annotate(Tool.Idempotent, true),
] as const;

const sender = Agent.make("sender", {
  instructions: "Read, send, then put.",
  tools: senderTools,
  output: SentAnswer,
  maxTurns: 2,
});

const resultOf = (tool: string, prompt: Prompt.Prompt) =>
  prompt.content
    .flatMap((message) => (message.role === "tool" ? message.content : []))
    .find(
      (part): part is Prompt.ToolResultPart =>
        part.type === "tool-result" && part.name === tool,
    );

const coder = Agent.make("coder", {
  instructions: "Run a command.",
  tools: [Agent.Bash],
  output: BashAnswer,
  maxTurns: 2,
});

const useBash = ({ log }: TestInput) => {
  const models = makeFakeModels(({ prompt }) => {
    const ran = resultOf("bash", prompt);
    const call =
      ran === undefined
        ? {
            name: "bash",
            params: { command: `echo "ran bash" >> '${log}'; sleep 60` },
          }
        : {
            name: "answer",
            params: { isFailure: ran.isFailure, result: ran.result },
          };

    return Effect.succeed(fakeReply({ calls: [call] }));
  });

  return Effect.gen(function* () {
    const vms = yield* RunVms;
    const vm = yield* vms
      .start({ name: "main", image: "test" })
      .pipe(Effect.orDie);
    const conversation = yield* coder
      .start({ model: "radius/model-a" })
      .pipe(Effect.provideService(Agent.Checkout, { vm, directory: "/" }));

    return yield* conversation.ask({ name: "work", prompt: "Begin." });
  }).pipe(Effect.scoped, Effect.provide(models.layer));
};

const approveBesideAgent = ({ log }: TestInput) => {
  const models = makeFakeModels(({ prompt }) =>
    Effect.gen(function* () {
      const ran = resultOf("bash", prompt);
      if (ran !== undefined)
        return fakeReply({
          calls: [
            {
              name: "answer",
              params: { isFailure: ran.isFailure, result: ran.result },
            },
          ],
        });

      write(log, "ran request");
      yield* Effect.sleep("1 second");

      const command = `echo "ran bash" >> '${log}'; sleep 1; echo done`;
      return fakeReply({ calls: [{ name: "bash", params: { command } }] });
    }),
  );

  return Effect.gen(function* () {
    write(log, "body");
    const vms = yield* RunVms;
    const vm = yield* vms
      .start({ name: "main", image: "test" })
      .pipe(Effect.orDie);
    const conversation = yield* coder
      .start({ model: "radius/model-a" })
      .pipe(Effect.provideService(Agent.Checkout, { vm, directory: "/" }));

    const [answer] = yield* Effect.all(
      [
        conversation.ask({ name: "work", prompt: "Begin." }),
        waitForApproval("merge"),
      ],
      { concurrency: "unbounded" },
    );
    return answer;
  }).pipe(Effect.scoped, Effect.provide(models.layer));
};

const useAgent = ({ log, crash }: TestInput) => {
  const reach = (point: TestInput["crash"], line: string) =>
    Effect.sync(() => {
      write(log, line);
      if (crash !== point || readLog(log).includes("crashed")) return;

      write(log, "crashed");
      process.exit(1);
    });

  const models = makeFakeModels(({ prompt, sessionId }) =>
    Effect.gen(function* () {
      const sent = resultOf("send", prompt);
      yield* reach(
        "request",
        `request ${sent === undefined ? 1 : 2} ${sessionId}`,
      );
      if (sent === undefined)
        return fakeReply({
          calls: [
            { name: "read", params: {} },
            { name: "send", params: {} },
            { name: "put", params: {} },
          ],
          cost: 0.25,
        });

      const { isFailure, result } = sent;
      return fakeReply({
        calls: [{ name: "answer", params: { isFailure, result } }],
        cost: 0.5,
      });
    }),
  );

  const tools = Toolkit.make(...senderTools).toLayer({
    read: () => Effect.as(reach("read", "ran read"), "read"),
    send: () => Effect.as(reach("send", "ran send"), "sent"),
    put: () => Effect.as(reach("put", "ran put"), "put"),
  });

  return Effect.gen(function* () {
    const conversation = yield* sender.start({ model: "radius/model-a" });

    return yield* conversation.ask({ name: "work", prompt: "Begin." });
  }).pipe(Effect.provide([models.layer, tools]));
};

/** Runs steps at the same time, waits for an approval and runs one more step. */
const Approve = defineWorkflow({
  name: "Approve",
  description: "Waits for an approval",
  input: TestInput,
  output: Schema.Struct({ total: Schema.Finite }),
  sameWork,
  run: ({ log }) =>
    Effect.gen(function* () {
      yield* Workflow.addFinalizer(() =>
        Effect.sync(() => write(log, "cleaned")),
      );

      const parts = yield* Effect.all(
        [add(log, "a", 1), add(log, "b", 2), add(log, "c", 3)],
        { concurrency: "unbounded" },
      );

      yield* waitForApproval("merge");
      const last = yield* add(log, "d", 4);

      return { total: parts[0] + parts[1] + parts[2] + last };
    }),
});

/** Writes a log and fails one step, then waits for an approval while a slow step runs. */
const ApproveBesideStep = defineWorkflow({
  name: "ApproveBesideStep",
  description: "Waits while a step works",
  input: TestInput,
  output: Schema.Void,
  sameWork,
  run: ({ log }) =>
    Effect.gen(function* () {
      yield* step({
        name: "check",
        error: Schema.String,
        execute: Effect.logWarning("Checks", { red: 2 }).pipe(
          Effect.annotateLogs({ file: "a.ts" }),
          Effect.andThen(Effect.fail("2 checks are red")),
        ),
      }).pipe(Effect.ignore);

      const slow = Effect.sync(() => write(log, "ran slow")).pipe(
        Effect.andThen(Effect.sleep("2 seconds")),
      );
      yield* Effect.all(
        [step({ name: "slow", execute: slow }), waitForApproval("merge")],
        { concurrency: "unbounded" },
      );
    }),
});

/** Its step stops the worker each time. */
const Crash = defineWorkflow({
  name: "Crash",
  description: "Crashes",
  input: TestInput,
  output: Schema.Void,
  sameWork,
  run: () => crash,
});

/** As `Crash`, but its step first starts a command in its own process group. */
const Background = defineWorkflow({
  name: "Background",
  description: "Leaves a command behind",
  input: TestInput,
  output: Schema.Void,
  sameWork,
  run: ({ log }) =>
    step({
      name: "background",
      execute: Effect.sync(() => {
        Bun.spawn([
          "setsid",
          "sh",
          "-c",
          'while true; do echo alive >> "$0"; sleep 0.02; done',
          log,
        ]);
        Bun.sleepSync(200);
        process.exit(1);
      }),
    }),
});

/** Saves a step before each of seven crashes. */
const Progress = defineWorkflow({
  name: "Progress",
  description: "Crashes between saved steps",
  input: TestInput,
  output: Schema.Void,
  sameWork,
  run: ({ log }) =>
    Effect.gen(function* () {
      for (let i = 1; i <= 7; i++) {
        yield* add(log, `saved-${i}`, i);

        yield* step({
          name: `crash-${i}`,
          execute: Effect.sync(() => {
            if (readLog(log).includes(`crashed ${i}`)) return;

            write(log, `crashed ${i}`);
            process.exit(1);
          }),
        });
      }
    }),
});

/** Its first worker stops while the VM runs. */
const UseVm = defineWorkflow({
  name: "UseVm",
  description: "Uses a VM",
  input: TestInput,
  output: VmAnswer,
  sameWork,
  run: ({ log }) =>
    step({
      name: "use-vm",
      success: VmAnswer,
      execute: Effect.gen(function* () {
        const vms = yield* RunVms;
        const { guest, restarted } = yield* vms.start({
          name: "main",
          image: "test",
        });

        if (!readLog(log).includes("stopped")) {
          write(log, "stopped");
          process.exit(1);
        }

        const { output } = yield* guest.runCommand({
          command: "echo hello",
          directory: "/",
          timeoutSeconds: 5,
        });

        return { restarted, output };
      }).pipe(Effect.scoped, Effect.orDie),
    }),
});

/** Its first worker waits until its VM stops. */
const LoseVm = defineWorkflow({
  name: "LoseVm",
  description: "Loses its VM",
  input: TestInput,
  output: RestartAnswer,
  sameWork,
  run: ({ log }) =>
    step({
      name: "lose-vm",
      success: RestartAnswer,
      execute: Effect.gen(function* () {
        const vms = yield* RunVms;
        const { restarted } = yield* vms.start({
          name: "main",
          image: "test",
        });

        if (!readLog(log).includes("started")) {
          write(log, "started");
          return yield* Effect.never;
        }

        return { restarted };
      }).pipe(Effect.scoped, Effect.orDie),
    }),
});

/** Its agent runs one command that has no end, then answers with the result. */
const UseBash = defineWorkflow({
  name: "UseBash",
  description: "Runs a command of an agent",
  input: TestInput,
  output: BashAnswer,
  errors: Agent.AskError,
  sameWork,
  run: useBash,
});

/** As `UseBash`, but the command ends, and an approval can come while the agent works. */
const ApproveBesideAgent = defineWorkflow({
  name: "ApproveBesideAgent",
  description: "Waits while an agent works",
  input: TestInput,
  output: BashAnswer,
  errors: Agent.AskError,
  sameWork,
  run: approveBesideAgent,
});

/** Its agent calls `read`, `send` and `put`, then answers with the result of `send`. */
const UseAgent = defineWorkflow({
  name: "UseAgent",
  description: "Asks an agent",
  input: TestInput,
  output: SentAnswer,
  errors: Agent.AskError,
  sameWork,
  run: useAgent,
});

/** Shows the API keys that its worker has. */
const ShowKeys = defineWorkflow({
  name: "ShowKeys",
  description: "Shows the API keys",
  input: TestInput,
  output: Schema.Array(Schema.String),
  sameWork,
  run: () =>
    step({
      name: "show-keys",
      success: Schema.Array(Schema.String),
      execute: Effect.sync(() =>
        Object.entries(process.env)
          .filter(([name]) => name.includes("API_KEY"))
          .map(([name, value]) => `${name}=${value}`),
      ),
    }),
});

const ShowKeysOfChild = defineWorkflow({
  name: "ShowKeysOfChild",
  description: "Shows the API keys of a child run",
  input: TestInput,
  output: Schema.Json,
  sameWork,
  run: ({ log }) =>
    Effect.gen(function* () {
      const child = yield* startRun({
        name: "child",
        workflow: "tests/ShowKeys",
        input: { log: `${log}-child` },
      });
      const { outcome } = yield* waitForAnyRun({ name: "end", runs: [child] });

      return outcome;
    }),
});

/** Asks for a model, but sends no request to it. */
const ShowModel = defineWorkflow({
  name: "ShowModel",
  description: "Asks for a model",
  input: TestInput,
  output: WorkerAnswer,
  sameWork,
  run: () =>
    step({
      name: "show-model",
      success: WorkerAnswer,
      execute: Effect.gen(function* () {
        const models = yield* Models;
        yield* models.languageModel({
          model: "radius/model-a",
          thinking: "medium",
          promptCache: "short",
          sessionId: "show",
        });

        const { id } = yield* ProcessWorker;
        return { worker: id };
      }).pipe(Effect.orDie),
    }),
});

/** Waits three seconds without a process. */
const Sleep = defineWorkflow({
  name: "Sleep",
  description: "Waits for a timer",
  input: TestInput,
  output: Schema.Void,
  sameWork,
  run: () =>
    DurableClock.sleep({
      name: "wait",
      duration: "3 seconds",
      inMemoryThreshold: 0,
    }),
});

/** Waits for two approvals that have the same name by mistake. */
const ApproveTwice = defineWorkflow({
  name: "ApproveTwice",
  description: "Uses the name of an approval twice",
  input: TestInput,
  output: Schema.Void,
  sameWork,
  run: ({ log }) =>
    Effect.gen(function* () {
      yield* waitForApproval("merge");
      yield* waitForApproval("merge");
      write(log, "approved twice");
    }),
});

const Fail = defineWorkflow({
  name: "Fail",
  description: "Fails",
  input: TestInput,
  output: Schema.Void,
  errors: Schema.String,
  sameWork,
  run: () => Effect.fail("the checks failed"),
});

/** Starts three runs of `Approve` and returns their logs in the order in which they end. */
const Parent = defineWorkflow({
  name: "Parent",
  description: "Starts other runs",
  input: TestInput,
  output: Schema.Struct({ ended: Schema.Array(Schema.Json) }),
  sameWork,
  run: ({ log }) =>
    Effect.gen(function* () {
      yield* Workflow.addFinalizer(() =>
        Effect.sync(() => write(log, "cleaned")),
      );

      let active: ReadonlyArray<ChildRun> = yield* Effect.forEach(
        ["1", "2", "3"],
        (name) =>
          startRun({
            name,
            workflow: "tests/Approve",
            input: { log: `${log}-${name}` },
          }),
      );

      const ended: Array<Schema.Json> = [];
      while (active.length > 0) {
        const { run, outcome } = yield* waitForAnyRun({
          name: `child ${ended.length}`,
          runs: active,
        });
        ended.push({ run, outcome });
        active = active.filter((other) => other !== run);
      }

      return { ended };
    }),
});

/** Shows widgets before and after a wait, which makes a replay. */
const ShowWidgets = defineWorkflow({
  name: "ShowWidgets",
  description: "Shows widgets",
  input: TestInput,
  output: Schema.Void,
  sameWork,
  run: () =>
    Effect.gen(function* () {
      const showPages = (value: number) =>
        showWidget("pages", Widget.counts([{ label: "Merged", value }]));

      yield* showPages(1);
      yield* showWidget(
        "budget",
        Widget.progress({
          label: "Today",
          value: 2,
          limit: 30,
          unit: "dollars",
        }),
      );
      yield* showPages(2);
      yield* waitForApproval("merge");

      // Long enough for the test to see what the replay shows.
      yield* step({ name: "wait", execute: Effect.sleep("1 second") });
      yield* showPages(3);
    }),
});

/** Starts a run that Segno refuses and one that works after the end of this run. */
const Leave = defineWorkflow({
  name: "Leave",
  description: "Leaves a run behind",
  input: TestInput,
  output: Schema.Json,
  sameWork,
  run: ({ log }) =>
    Effect.gen(function* () {
      yield* startRun({
        name: "left",
        workflow: "tests/Approve",
        input: { log: `${log}-left` },
      });
      const invalid = yield* startRun({
        name: "invalid",
        workflow: "tests/Approve",
        input: {},
      });
      const unknown = yield* startRun({
        name: "unknown",
        workflow: "tests/Unknown",
        input: {},
      });

      const first = yield* waitForAnyRun({ name: "first", runs: [invalid] });
      const second = yield* waitForAnyRun({ name: "second", runs: [unknown] });

      return [first.outcome, second.outcome];
    }),
});

/** Two steps in sequence. The first one can be interrupted for a minute. */
const twoSteps = (name: string, firstTakes: Duration.Input) =>
  defineWorkflow({
    name,
    description: "Runs two steps",
    input: TestInput,
    output: Schema.Void,
    sameWork,
    run: ({ log }) =>
      Effect.gen(function* () {
        yield* Workflow.addFinalizer(() =>
          Effect.sync(() => write(log, "cleaned")),
        );

        for (const name of ["first", "second"])
          yield* step({
            name,
            execute: Effect.gen(function* () {
              write(log, `ran ${name}`);
              yield* Effect.sleep(name === "first" ? firstTakes : 0);
              write(log, `ended ${name}`);
            }),
          });
      }),
  });

const TwoSteps = twoSteps("TwoSteps", "1 second");
const LongStep = twoSteps("LongStep", "1 minute");

/** Works until a person asks it to drain. */
const Drain = defineWorkflow({
  name: "Drain",
  description: "Works in rounds",
  input: TestInput,
  output: Schema.Void,
  sameWork,
  run: ({ log }) =>
    Effect.gen(function* () {
      for (let round = 1; ; round++) {
        if (yield* isDrainRequested(String(round))) return;

        yield* step({
          name: `round ${round}`,
          execute: Effect.gen(function* () {
            write(log, "began");
            yield* Effect.sleep("200 millis");
            write(log, "ended");
          }),
        });
      }
    }),
});

const Fix = defineWorkflow({
  name: "Fix",
  description: "Fixes an issue",
  input: Schema.Struct({ issue: Schema.Finite }),
  output: Schema.Void,
  sameWork: ({ issue }) => String(issue),
  run: () => Effect.void,
});

const Research = defineWorkflow({
  name: "Research",
  description: "Researches a topic",
  input: Schema.Struct({ topic: Schema.String }),
  output: Schema.Void,
  sameWork: ({ topic }) => topic,
  costLimit: 20,
  run: () => Effect.void,
});

const workflowNamed = (name: string) =>
  defineWorkflow({
    name,
    description: "Does nothing",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Void,
    sameWork: ({ id }) => id,
    run: () => Effect.void,
  });

export const workflows: ReadonlyArray<DefinedWorkflow> = [
  Fix,
  Research,
  workflowNamed("First"),
  workflowNamed("Second"),
  Approve,
  ApproveBesideStep,
  Crash,
  Background,
  Progress,
  UseVm,
  LoseVm,
  UseBash,
  ApproveBesideAgent,
  UseAgent,
  ShowModel,
  ShowKeys,
  ShowKeysOfChild,
  Sleep,
  ApproveTwice,
  Fail,
  Parent,
  Leave,
  ShowWidgets,
  TwoSteps,
  LongStep,
  Drain,
];
