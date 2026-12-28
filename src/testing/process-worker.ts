/** The worker program of the tests. */
import { Config, Effect, Layer, Schema } from "effect";
import { MessageStorage, type Reply } from "effect/cluster";
import { type Prompt, Tool, Toolkit } from "effect/ai";
import { SqlClient } from "effect/sql";
import { DurableClock, Workflow } from "effect/workflow";
import { appendFileSync } from "node:fs";
import * as Agent from "../agent/agent.ts";
import { fakeReply, makeFakeModels } from "../agent/fake-models.ts";
import { messageStorageLayer } from "../engine.ts";
import { runProcessWorker } from "../process-worker.ts";
import { RunVms } from "../vm/run-vms.ts";
import { implementWorkflow, step, waitForApproval } from "../workflow.ts";
import {
  Approve,
  ApproveTwice,
  ApproveBesideAgent,
  ApproveBesideStep,
  Background,
  Crash,
  Fail,
  LoseVm,
  Progress,
  readLog,
  Sleep,
  TestInput,
  UseAgent,
  UseBash,
  UseVm,
} from "./workflows.ts";

const write = (log: string, line: string) => appendFileSync(log, `${line}\n`);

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
  output: UseAgent.successSchema,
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
  tools: [],
  output: ApproveBesideAgent.successSchema,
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
    const conversation = yield* coder.start({
      model: "model-a",
      checkout: { vm, directory: "/" },
    });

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
    const conversation = yield* coder.start({
      model: "model-a",
      checkout: { vm, directory: "/" },
    });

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
    const conversation = yield* sender.start({ model: "model-a" });

    return yield* conversation.ask({ name: "work", prompt: "Begin." });
  }).pipe(Effect.provide([models.layer, tools]));
};

/** The engine also saves a temporary `Suspended` for a step that the workflow did not reach yet. */
const hasResult = (reply: Reply.Reply<any>) =>
  reply._tag === "WithExit" &&
  reply.exit._tag === "Success" &&
  Workflow.isResult(reply.exit.value) &&
  reply.exit.value._tag === "Complete";

/** Numbers the writes of this worker, logs them and stops the worker at the chosen one. */
const observedStorageLayer = Layer.effect(
  MessageStorage.MessageStorage,
  Effect.gen(function* () {
    const storage = yield* MessageStorage.MessageStorage;
    const sql = yield* SqlClient.SqlClient;
    const runId = yield* Config.String("SEGNO_RUN_ID");

    const [row] = yield* sql`SELECT input FROM runs WHERE id = ${runId}`;
    const { log, kill } = yield* Schema.decodeUnknownEffect(TestInput)(
      row?.["input"],
    );

    write(log, "worker");
    const worker = readLog(log).filter((line) => line === "worker").length;
    const stepNames = new Map<string, string>();
    let writes = 0;

    const killAt = (number: number, when: "before" | "after") => {
      if (kill?.worker !== worker) return;
      if (kill.write !== number || kill.when !== when) return;

      write(log, "killed");
      process.exit(1);
    };

    const around = <A, E, R>(effect: Effect.Effect<A, E, R>, saves?: string) =>
      Effect.suspend(() => {
        const number = ++writes;
        write(log, `write ${worker}`);
        killAt(number, "before");

        return Effect.tap(effect, () =>
          Effect.sync(() => {
            if (saves !== undefined) write(log, `saved ${saves}`);
            killAt(number, "after");
          }),
        );
      });

    return MessageStorage.MessageStorage.of({
      ...storage,
      saveRequest: (message) =>
        around(storage.saveRequest(message)).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              const { tag, payload, requestId } = message.envelope;
              if (tag !== "activity") return;

              const id =
                result._tag === "Duplicate" ? result.originalId : requestId;
              stepNames.set(String(id), (payload as { name: string }).name);
            }),
          ),
        ),
      saveEnvelope: (message) => around(storage.saveEnvelope(message)),
      saveReply: (reply) =>
        around(
          storage.saveReply(reply),
          hasResult(reply.reply)
            ? stepNames.get(String(reply.reply.requestId))
            : undefined,
        ),
      clearReplies: (requestId, options) =>
        around(storage.clearReplies(requestId, options)),
    });
  }).pipe(Effect.orDie),
).pipe(Layer.provide(messageStorageLayer));

runProcessWorker(
  [
    implementWorkflow(Approve, ({ log }) =>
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
    ),

    implementWorkflow(ApproveBesideStep, ({ log }) =>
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
    ),

    implementWorkflow(Crash, () => crash),

    implementWorkflow(Background, ({ log }) =>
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
    ),

    implementWorkflow(Progress, ({ log }) =>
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
    ),

    implementWorkflow(UseVm, ({ log }) =>
      step({
        name: "use-vm",
        success: UseVm.successSchema,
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
    ),

    implementWorkflow(LoseVm, ({ log }) =>
      step({
        name: "lose-vm",
        success: LoseVm.successSchema,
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
    ),

    implementWorkflow(UseAgent, useAgent),

    implementWorkflow(UseBash, useBash),

    implementWorkflow(ApproveBesideAgent, approveBesideAgent),

    implementWorkflow(Sleep, () =>
      DurableClock.sleep({
        name: "wait",
        duration: "3 seconds",
        inMemoryThreshold: 0,
      }),
    ),

    implementWorkflow(ApproveTwice, ({ log }) =>
      Effect.gen(function* () {
        yield* waitForApproval("merge");
        yield* waitForApproval("merge");
        write(log, "approved twice");
      }),
    ),

    implementWorkflow(Fail, () => Effect.fail("the checks failed")),
  ],
  { storage: observedStorageLayer },
);
