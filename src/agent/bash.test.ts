import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Layer, Schema } from "effect";
import { type Prompt, Tool } from "effect/ai";
import { RpcClientError } from "effect/rpc";
import { Socket } from "effect/socket";
import { TestClock } from "effect/testing";
import { Workflow, WorkflowEngine } from "effect/workflow";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessWorker, ProcessWorkerId } from "../process-worker-service.ts";
import { startGuestProgram } from "../testing/guest.ts";
import { unlimitedBudgetLayer } from "../testing/run-budget.ts";
import { makeFakeRunEvents } from "../testing/run-events.ts";
import { startFakeVmd } from "../testing/vmd.ts";
import type { CommandResult } from "../vm/guest.ts";
import { startVm, type Vm } from "../vm/vm.ts";
import { ImageId, VmId } from "../vm/vmd.ts";
import { defineWorkflow } from "../workflow.ts";
import * as Agent from "./agent.ts";
import { fakeReply, makeFakeModels } from "./fake-models.ts";

const NOTE = "The VM restarted. Programs that ran in the background are gone.";

const definition = {
  instructions: "Run the commands.",
  output: Schema.Struct({}),
  maxTurns: 10,
};
const coder = Agent.make("coder", { ...definition, tools: [Agent.Bash] });
const writer = Agent.make("writer", { ...definition, tools: [] });

const Run = Workflow.make("Run", {
  payload: { id: Schema.String },
  idempotencyKey: ({ id }) => id,
});

type Params = Record<string, Schema.Json>;

/** The agent sends one command in each turn, then answers. */
const modelsThatRun = (commands: ReadonlyArray<Params>) => {
  const left = [...commands];

  return makeFakeModels(() =>
    Effect.sync(() => {
      const params = left.shift();

      return fakeReply({
        calls: [
          params === undefined
            ? { name: "answer", params: {} }
            : { name: "bash", params },
        ],
      });
    }),
  );
};

const work = (
  models: ReturnType<typeof makeFakeModels>,
  checkout: Agent.Checkout["Service"],
  stop: Effect.Effect<never>,
  agent: typeof coder | typeof writer = coder,
) =>
  Run.execute({ id: "run-1" }).pipe(
    Effect.provide(
      Run.toLayer(() =>
        Effect.gen(function* () {
          const conversation = yield* agent
            .start({ model: "radius/model-a" })
            .pipe(Effect.provideService(Agent.Checkout, checkout));
          yield* conversation.ask({ name: "work", prompt: "Begin." });
        }).pipe(Effect.orDie),
      ).pipe(
        Layer.provide([
          models.layer,
          unlimitedBudgetLayer,
          makeFakeRunEvents().layer,
          Layer.succeed(ProcessWorker, {
            id: ProcessWorkerId.make("worker-1"),
            stop,
          }),
        ]),
        Layer.provideMerge(WorkflowEngine.layerMemory),
      ),
    ),
  );

const unexpectedStop = Effect.die("The worker stopped");

const resultsOf = ({ requests }: ReturnType<typeof makeFakeModels>) =>
  (requests.at(-1)?.prompt.content ?? [])
    .flatMap((message) => (message.role === "tool" ? message.content : []))
    .filter(
      (part): part is Prompt.ToolResultPart => part.type === "tool-result",
    )
    .map(({ isFailure, result }) => ({ isFailure, result }));

const success = (result: Params) => ({ isFailure: false, result });

/** Runs the commands with the real guest program. */
async function runInGuest(
  commands: (directory: string) => ReadonlyArray<Params>,
  checkoutDirectory = "",
) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "bash-")));
  const program = startGuestProgram(directory);
  const vmd = startFakeVmd({ directory, guestSocket: program.socket });
  const models = modelsThatRun(commands(directory));

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const vm = yield* startVm({
          socket: vmd.socket,
          image: ImageId.make(`sha256:${"a".repeat(64)}`),
          vm: VmId.make("vm-1"),
        });

        yield* work(
          models,
          { vm, directory: join(directory, checkoutDirectory) },
          unexpectedStop,
        );
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    return { directory, results: resultsOf(models) };
  } finally {
    vmd.close();
    await program.stop();
    rmSync(directory, { recursive: true });
  }
}

const DONE: CommandResult = { exitCode: 0, output: "", omittedBytes: 0 };

/** A VM without a guest program, which records the requests. */
const fakeVm = ({
  restarted = false,
  runCommand = Effect.succeed(DONE),
  sync = Effect.void,
}: {
  readonly restarted?: boolean;
  readonly runCommand?: Effect.Effect<
    CommandResult,
    RpcClientError.RpcClientError
  >;
  readonly sync?: Effect.Effect<void, RpcClientError.RpcClientError>;
} = {}) => {
  const requests: Array<unknown> = [];
  let isDue = restarted;

  const guest = {
    runCommand: (request: unknown) => {
      requests.push(request);
      return runCommand;
    },
    sync: () => {
      requests.push("sync");
      return sync;
    },
  } as unknown as Vm["guest"];

  const vm: Vm = {
    guest,
    restarted,
    stopped: Effect.never,
    takeRestartNotice: Effect.sync(() => {
      const wasDue = isDue;
      isDue = false;
      return wasDue;
    }),
  };

  return { checkout: { vm, directory: "/checkout" }, requests };
};

const runInFake = async (
  vm: ReturnType<typeof fakeVm>,
  commands: ReadonlyArray<Params>,
) => {
  const models = modelsThatRun(commands);
  await Effect.runPromise(work(models, vm.checkout, unexpectedStop));

  return resultsOf(models);
};

test("only an agent with the tool Bash can run a command", async () => {
  const vm = fakeVm({ restarted: true });
  const models = modelsThatRun([{ command: "make" }]);

  await Effect.runPromise(work(models, vm.checkout, unexpectedStop, writer));

  expect(models.requests[0]!.tools).not.toContain("bash");
  expect(resultsOf(models)).toMatchObject([{ isFailure: true }]);
  expect(JSON.stringify(resultsOf(models))).not.toContain(NOTE);
  expect(vm.requests).toEqual([]);
});

test("a workflow does not compile if its agent has Bash but no checkout", () => {
  const workflow = {
    name: "Work",
    description: "Runs commands",
    input: Schema.Struct({}),
    output: Schema.Struct({}),
    errors: Agent.AskError,
    sameWork: () => "work",
  };
  const begin = { name: "work", prompt: "Begin." };
  const { checkout } = fakeVm();

  defineWorkflow({
    ...workflow,
    run: () =>
      writer
        .start({ model: "radius/model-a" })
        .pipe(Effect.flatMap(({ ask }) => ask(begin))),
  });

  defineWorkflow({
    ...workflow,
    run: () =>
      coder.start({ model: "radius/model-a" }).pipe(
        Effect.provideService(Agent.Checkout, checkout),
        Effect.flatMap(({ ask }) => ask(begin)),
      ),
  });

  const withoutCheckout = coder
    .start({ model: "radius/model-a" })
    .pipe(Effect.flatMap(({ ask }) => ask(begin)));

  // @ts-expect-error Nothing provides the checkout.
  // @effect-diagnostics-next-line missingEffectContext:off
  defineWorkflow({ ...workflow, run: () => withoutCheckout });
});

test("an agent cannot have another tool with the name bash", () => {
  const other = Tool.make("bash", { success: Schema.String });

  expect(() => Agent.make("coder", { ...definition, tools: [other] })).toThrow(
    "reserves",
  );
});

describe("with the real guest program", () => {
  test("each command starts in the directory", async () => {
    const { directory, results } = await runInGuest(() => [
      { command: "cd /; pwd" },
      { command: "pwd; exit 3" },
    ]);

    expect(results).toEqual([
      success({ exitCode: 0, output: "/\n", omittedBytes: 0 }),
      success({ exitCode: 3, output: `${directory}\n`, omittedBytes: 0 }),
    ]);
  });

  test("the time limit stops a command and keeps its output", async () => {
    const { results } = await runInGuest(() => [
      { command: "echo begin; sleep 20", timeoutSeconds: 1 },
    ]);

    expect(results).toEqual([
      success({ exitCode: null, output: "begin\n", omittedBytes: 0 }),
    ]);
  });

  test("only the end of a long output comes back", async () => {
    const { results } = await runInGuest(() => [
      {
        command:
          "printf head; head -c 99996 /dev/zero | tr '\\0' x; printf tail",
      },
    ]);

    expect(results).toEqual([
      success({
        exitCode: 0,
        output: `${"x".repeat(29_996)}tail`,
        omittedBytes: 70_004,
      }),
    ]);
  });

  test("a directory that is gone is a failure for the agent", async () => {
    const { results } = await runInGuest(
      () => [{ command: "pwd" }, { command: "pwd" }],
      "missing",
    );

    expect(results).toEqual([
      { isFailure: true, result: expect.any(String) },
      { isFailure: true, result: expect.any(String) },
    ]);
  });
});

test("the default time limit is 120 seconds, and sync follows the command", async () => {
  const vm = fakeVm();
  await runInFake(vm, [{ command: "make" }]);

  expect(vm.requests).toEqual([
    { command: "make", directory: "/checkout", timeoutSeconds: 120 },
    "sync",
  ]);
});

test("a time limit that is not allowed runs nothing", async () => {
  const vm = fakeVm();
  const results = await runInFake(vm, [
    { command: "make", timeoutSeconds: 1801 },
    { command: "make", timeoutSeconds: 0 },
  ]);

  expect(results.map(({ isFailure }) => isFailure)).toEqual([true, true]);
  expect(vm.requests).toEqual([]);
});

test("the cut does not split a character", async () => {
  const output = `😀${"x".repeat(29_999)}`;
  const vm = fakeVm({
    runCommand: Effect.succeed({ exitCode: 0, output, omittedBytes: 5 }),
  });

  expect(await runInFake(vm, [{ command: "make" }])).toEqual([
    success({ exitCode: 0, output: "x".repeat(29_999), omittedBytes: 9 }),
  ]);
});

describe("the restart note", () => {
  const command = { command: "make" };

  test("is only in the first result after a restart", async () => {
    const vm = fakeVm({ restarted: true });

    expect(await runInFake(vm, [command, command])).toEqual([
      success({ ...DONE, note: NOTE }),
      success(DONE),
    ]);
  });

  test("is also in a failure", async () => {
    const vm = fakeVm({ restarted: true });
    const [refused, next] = await runInFake(vm, [{}, command]);

    expect(refused).toEqual({
      isFailure: true,
      result: expect.stringContaining(NOTE),
    });
    expect(next).toEqual(success(DONE));
  });

  test("is absent without a restart", async () => {
    expect(await runInFake(fakeVm(), [command])).toEqual([success(DONE)]);
  });
});

describe("a VM that is lost stops the worker and saves no result", () => {
  /** Returns the second at which the worker stops. */
  const stopSecond = (vm: ReturnType<typeof fakeVm>, params: Params) => {
    const models = modelsThatRun([params]);

    return Effect.runPromise(
      Effect.gen(function* () {
        let stoppedAt: number | undefined;
        const stop = Effect.clockWith((clock) =>
          Effect.sync(() => {
            stoppedAt = clock.currentTimeMillisUnsafe() / 1000;
          }),
        ).pipe(Effect.andThen(Effect.never));

        const running = yield* Effect.forkChild(
          work(models, vm.checkout, stop),
        );
        while (vm.requests.length === 0) yield* TestClock.adjust(0);

        for (let second = 0; second < 200 && stoppedAt === undefined; second++)
          yield* TestClock.adjust("1 second");

        yield* TestClock.adjust("1 minute");
        expect(running.pollUnsafe()).toBeUndefined();
        expect(models.requests).toHaveLength(1);
        yield* Fiber.interrupt(running);

        return stoppedAt;
      }).pipe(Effect.provide(TestClock.layer())),
    );
  };

  const broken = Effect.fail(
    new RpcClientError.RpcClientError({
      reason: new Socket.SocketReadError({ cause: new Error("closed") }),
    }),
  );

  test.each([
    { name: "the command", vm: () => fakeVm({ runCommand: Effect.never }) },
    { name: "sync", vm: () => fakeVm({ sync: Effect.never }) },
  ])("$name has no end", async ({ vm }) => {
    const params = { command: "make", timeoutSeconds: 10 };

    expect(await stopSecond(vm(), params)).toBe(40);
  });

  test.each([
    { name: "the command", vm: () => fakeVm({ runCommand: broken }) },
    { name: "sync", vm: () => fakeVm({ sync: broken }) },
  ])("the connection breaks during $name", async ({ vm }) => {
    expect(await stopSecond(vm(), { command: "make" })).toBeLessThan(2);
  });
});
