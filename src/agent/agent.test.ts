import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  Clock,
  type Config,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Schema,
} from "effect";
import { AiError, type Prompt, Tool, Toolkit } from "effect/ai";
import { TestClock } from "effect/testing";
import { DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import { ProcessWorker, ProcessWorkerId } from "../process-worker-service.ts";
import { modelPricesOf } from "../testing/model-prices.ts";
import {
  eventStream,
  startFakeProvider,
  usage,
} from "../testing/model-provider.ts";
import { RunEvents } from "../run-events.ts";
import { unlimitedBudgetLayer } from "../testing/run-budget.ts";
import { makeFakeRunEvents } from "../testing/run-events.ts";
import * as Agent from "./agent.ts";
import { type FakeRequest, fakeReply, makeFakeModels } from "./fake-models.ts";
import {
  conversationTooLong,
  hasStaleReasoning,
  type Models,
  withStaleReasoning,
} from "./models.ts";
import { modelsLayer } from "./model-router.ts";
import { RunBudget } from "./run-budget.ts";

class Refused extends Schema.TaggedError<
  Refused,
  { readonly brand: unique symbol }
>()("Refused", { reason: Schema.String }) {}

const look = Tool.make("look", {
  parameters: Schema.Struct({ at: Schema.String }),
  success: Schema.String,
}).annotate(Tool.Readonly, true);

const change = Tool.make("change", {
  parameters: Schema.Struct({ to: Schema.String }),
  success: Schema.String,
  failure: Refused,
});

const toolkit = Toolkit.make(look, change);

const helper = Agent.make("helper", {
  instructions: "Help the user.",
  tools: [look, change],
  output: Schema.Struct({ count: Schema.Int }),
  maxTurns: 4,
});

const answer = (count: unknown) => ({ name: "answer", params: { count } });
const lookAt = (at: string) => ({ name: "look", params: { at } });
const changeTo = (to: string) => ({ name: "change", params: { to } });

type Reply = Parameters<typeof fakeReply>[0];

/** Gives the replies in order. */
const scripted = (...replies: ReadonlyArray<Reply>) => {
  const left = [...replies];

  return makeFakeModels(() => {
    const next = left.shift();
    return next === undefined
      ? Effect.die(new Error("No reply is left"))
      : Effect.succeed(fakeReply(next));
  });
};

interface Handlers {
  readonly look?: (at: string) => Effect.Effect<string>;
  readonly change?: (to: string) => Effect.Effect<string, Refused>;
}

const Run = Workflow.make("Run", {
  payload: { id: Schema.String },
  success: Schema.Json,
  idempotencyKey: ({ id }) => id,
});

type Body = Effect.Effect<
  Schema.Json,
  never,
  | Models
  | RunBudget
  | RunEvents
  | ProcessWorker
  | Tool.HandlersFor<Toolkit.Tools<typeof toolkit>>
  | WorkflowEngine.WorkflowEngine
  | WorkflowEngine.WorkflowInstance
>;

const environment = (
  models: Layer.Layer<Models, Config.ConfigError>,
  body: Body,
  handlers: Handlers = {},
  events = makeFakeRunEvents(),
) => {
  const services = Layer.mergeAll(
    models,
    unlimitedBudgetLayer,
    events.layer,
    Layer.succeed(ProcessWorker, {
      work: (effect) => effect,
      id: ProcessWorkerId.make("worker-1"),
      stop: Effect.die("The worker stopped"),
    }),
    toolkit.toLayer({
      look: ({ at }) => handlers.look?.(at) ?? Effect.succeed(`saw ${at}`),
      change: ({ to }) =>
        handlers.change?.(to) ?? Effect.succeed(`changed to ${to}`),
    }),
  );

  return Run.toLayer(() => body).pipe(
    Layer.provide(services),
    Layer.provideMerge(WorkflowEngine.layerMemory),
  );
};

const run = (
  models: Layer.Layer<Models, Config.ConfigError>,
  body: Body,
  handlers?: Handlers,
) =>
  Effect.runPromise(
    Run.execute({ id: "run-1" }).pipe(
      Effect.provide(environment(models, body, handlers)),
    ),
  );

const start = helper.start({ model: "radius/model-a" });

const askOnce: Body = Effect.gen(function* () {
  const conversation = yield* start;
  return yield* conversation.ask({ name: "first", prompt: "Count." });
}).pipe(Effect.orDie);

const messagesOf = (request: FakeRequest | undefined) =>
  request?.prompt.content ?? [];

const rolesOf = (request: FakeRequest | undefined) =>
  messagesOf(request).map(({ role }) => role);

/** The tool results of the last message. */
const lastResults = (request: FakeRequest | undefined) => {
  const last = messagesOf(request).at(-1);
  if (last?.role !== "tool") throw new Error("The last message has no results");

  return last.content
    .filter((part) => part.type === "tool-result")
    .map(({ name, isFailure, result }) => ({ name, isFailure, result }));
};

const lastText = (request: FakeRequest | undefined) => {
  const last = messagesOf(request).at(-1);
  if (last?.role !== "user") throw new Error("The last message has no text");

  return last.content
    .filter((part): part is Prompt.TextPart => part.type === "text")
    .map(({ text }) => text)
    .join("");
};

describe("the answer", () => {
  test("a valid answer ends the work", async () => {
    const models = scripted({ calls: [answer(3)] });

    expect(await run(models.layer, askOnce)).toEqual({ count: 3 });
    expect(models.requests).toHaveLength(1);
    expect(rolesOf(models.requests[0])).toEqual(["system", "user"]);
    expect([...models.requests[0]!.tools].sort()).toEqual([
      "answer",
      "change",
      "compress",
      "look",
      "restore",
    ]);
  });

  test("each request says how to end the work", async () => {
    const models = scripted({ calls: [answer(3)] });

    await run(models.layer, askOnce);

    expect(lastText(models.requests[0])).toContain("call the tool `answer`");
  });

  test("an invalid answer goes back with the reason", async () => {
    const models = scripted(
      { calls: [answer("three")] },
      { calls: [answer(3)] },
    );

    expect(await run(models.layer, askOnce)).toEqual({ count: 3 });

    const [result] = lastResults(models.requests[1]);
    expect(result).toMatchObject({ name: "answer", isFailure: true });
    expect(result?.result).toContain("count");
  });

  test("an answer beside another call is refused, and the other call runs", async () => {
    const models = scripted(
      { calls: [answer(1), lookAt("a")] },
      { calls: [answer(2)] },
    );

    expect(await run(models.layer, askOnce)).toEqual({ count: 2 });
    expect(lastResults(models.requests[1])).toEqual([
      {
        name: "answer",
        isFailure: true,
        result: expect.stringContaining("did not accept"),
      },
      { name: "look", isFailure: false, result: "saw a" },
    ]);
  });

  test("a reply with only text leads to a request to continue", async () => {
    const models = scripted({ text: "I think." }, { calls: [answer(1)] });

    expect(await run(models.layer, askOnce)).toEqual({ count: 1 });
    expect(rolesOf(models.requests[1])).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(lastText(models.requests[1])).toContain("call the tool `answer`");
  });
});

describe("a conversation", () => {
  test("a second ask continues the first one", async () => {
    const models = scripted({ calls: [answer(1)] }, { calls: [answer(2)] });
    const body: Body = Effect.gen(function* () {
      const conversation = yield* start;
      const first = yield* conversation.ask({ name: "first", prompt: "One" });
      const second = yield* conversation.ask({ name: "second", prompt: "Two" });
      return [first, second];
    }).pipe(Effect.orDie);

    expect(await run(models.layer, body)).toEqual([{ count: 1 }, { count: 2 }]);
    expect(rolesOf(models.requests[1])).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "user",
    ]);
    expect(messagesOf(models.requests[1]).slice(0, 2)).toEqual([
      ...messagesOf(models.requests[0]),
    ]);
    expect(lastText(models.requests[1])).toStartWith("Two");
  });

  test("each conversation has its own session ID", async () => {
    const models = makeFakeModels(() =>
      Effect.succeed(fakeReply({ calls: [answer(1)] })),
    );
    const body: Body = Effect.gen(function* () {
      const one = yield* start;
      yield* one.ask({ name: "one", prompt: "One" });
      yield* one.ask({ name: "one again", prompt: "One again" });

      const two = yield* start;
      yield* two.ask({ name: "two", prompt: "Two" });
      return null;
    }).pipe(Effect.orDie);

    await run(models.layer, body);

    const [first, again, other] = models.requests.map(
      ({ sessionId }) => sessionId,
    );
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(again).toBe(first!);
    expect(other).not.toBe(first!);
  });

  test("a second ask waits for the end of the first one", async () => {
    const models = makeFakeModels((request) =>
      Effect.succeed(
        fakeReply({
          calls: [rolesOf(request).at(-1) === "tool" ? answer(1) : lookAt("a")],
        }),
      ),
    );
    const events: Array<string> = [];
    const body: Body = Effect.gen(function* () {
      const conversation = yield* start;
      const ask = (name: string) =>
        conversation
          .ask({ name, prompt: name })
          .pipe(Effect.tap(() => Effect.sync(() => events.push("answer"))));

      yield* Effect.all([ask("first"), ask("second")], {
        concurrency: "unbounded",
      });
      return null;
    }).pipe(Effect.orDie);

    await run(models.layer, body, {
      look: () =>
        Effect.sync(() => events.push("look")).pipe(
          Effect.andThen(Effect.sleep("20 millis")),
          Effect.as("seen"),
        ),
    });

    expect(events).toEqual(["look", "answer", "look", "answer"]);
    expect(rolesOf(models.requests[2])).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "user",
    ]);
  });
});

describe("limits", () => {
  test("a conversation can fail at the cost limit instead of a wait", async () => {
    const models = scripted();
    const body: Body = Effect.gen(function* () {
      const conversation = yield* helper.start({
        model: "radius/model-a",
        atCostLimit: "fail",
      });

      return yield* conversation.ask({ name: "first", prompt: "Count." });
    }).pipe(
      Effect.provideService(RunBudget, {
        allowsRequest: () => Effect.succeed(false),
        record: (_request, send) => send,
      }),
      Effect.catchTag("CostLimitReached", ({ agent }) => Effect.succeed(agent)),
      Effect.orDie,
    );

    expect(await run(models.layer, body)).toBe("helper");
    expect(models.requests).toEqual([]);
  });

  test("nothing of a cut-off reply runs", async () => {
    const looks: Array<string> = [];
    const models = scripted(
      { calls: [lookAt("a")], finishReason: "length" },
      { calls: [answer(1)] },
    );

    const result = await run(models.layer, askOnce, {
      look: (at) => Effect.sync(() => `${looks.push(at)}`),
    });

    expect(result).toEqual({ count: 1 });
    expect(looks).toEqual([]);
    expect(rolesOf(models.requests[1])).toEqual(["system", "user", "user"]);
    expect(lastText(models.requests[1])).toContain("cut off");
  });

  test("only two cut-off replies in sequence end the ask", async () => {
    const cutOff = { text: "Long", finishReason: "length" } as const;
    const failed: Body = askOnceError();

    const inSequence = scripted(cutOff, cutOff);
    expect(await run(inSequence.layer, failed)).toBe("ReplyCutOff");

    const apart = scripted(cutOff, { calls: [lookAt("a")] }, cutOff, {
      calls: [answer(1)],
    });
    expect(await run(apart.layer, askOnce)).toEqual({ count: 1 });
  });

  test("the turn limit counts for each ask", async () => {
    const models = scripted(
      ...Array.from({ length: 4 }, () => ({ calls: [lookAt("a")] })),
      ...Array.from({ length: 3 }, () => ({ calls: [lookAt("b")] })),
      { calls: [answer(1)] },
    );
    const body: Body = Effect.gen(function* () {
      const conversation = yield* start;
      const error = yield* conversation
        .ask({ name: "first", prompt: "One" })
        .pipe(Effect.flip);
      const requests = models.requests.length;
      const second = yield* conversation.ask({ name: "second", prompt: "Two" });
      return { error: error._tag, requests, second };
    }).pipe(Effect.orDie);

    expect(await run(models.layer, body)).toEqual({
      error: "TooManyTurns",
      requests: 4,
      second: { count: 1 },
    });
  });
});

function askOnceError(): Body {
  return Effect.gen(function* () {
    const conversation = yield* start;
    const error = yield* conversation
      .ask({ name: "first", prompt: "Count." })
      .pipe(Effect.flip);
    return error._tag;
  }).pipe(Effect.orDie);
}

describe("failed requests", () => {
  const failed = (reason: AiError.AiErrorReason) =>
    Effect.fail(AiError.make({ module: "Test", method: "ask", reason }));
  const overloaded = failed(
    new AiError.InternalProviderError({ description: "overloaded" }),
  );
  const refused = failed(
    new AiError.ContentPolicyError({ description: "blocked" }),
  );
  const answered = Effect.succeed(fakeReply({ calls: [answer(1)] }));

  type Send = ReturnType<Parameters<typeof makeFakeModels>[0]>;

  /** Records the second of each send. The last send repeats. */
  const timed = (...sends: ReadonlyArray<Send>) => {
    const seconds: Array<number> = [];
    const models = makeFakeModels(() =>
      Effect.gen(function* () {
        seconds.push((yield* Clock.currentTimeMillis) / 1000);
        return yield* sends[seconds.length - 1] ?? sends.at(-1)!;
      }),
    );
    return { ...models, seconds };
  };

  /** Moves the clock until the run ends. */
  const runInTestTime = (
    models: Layer.Layer<Models, Config.ConfigError>,
    body: Body,
    events = makeFakeRunEvents(),
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Run.execute({ id: "run-1" }).pipe(
          Effect.provide(environment(models, body, {}, events)),
          Effect.forkChild,
        );
        while (running.pollUnsafe() === undefined)
          yield* TestClock.adjust("1 second");

        return yield* Fiber.join(running);
      }).pipe(Effect.provide(TestClock.layer())),
    );

  const waitsOf = (seconds: ReadonlyArray<number>) =>
    seconds.slice(1).map((second, index) => second - seconds[index]!);

  test("an answer after four failed sends counts", async () => {
    const limited = failed(new AiError.RateLimitError({}));
    const models = timed(limited, limited, limited, limited, answered);

    expect(await runInTestTime(models.layer, askOnce)).toEqual({ count: 1 });
    expect(waitsOf(models.seconds)).toEqual([1, 2, 4, 8]);
  });

  test("the fifth failed send is the last one", async () => {
    const models = timed(overloaded);

    expect(await runInTestTime(models.layer, askOnceError())).toBe(
      "ModelFailed",
    );
    expect(waitsOf(models.seconds)).toEqual([1, 2, 4, 8]);
  });

  test("a request without an end is sent again after 10 minutes", async () => {
    let interrupted = 0;
    const endless = Effect.never.pipe(
      Effect.onInterrupt(() => Effect.sync(() => interrupted++)),
    );
    const models = timed(endless);

    expect(await runInTestTime(models.layer, askOnceError())).toBe(
      "ModelFailed",
    );
    expect(waitsOf(models.seconds)).toEqual([601, 602, 604, 608]);
    expect(interrupted).toBe(5);
  });

  test("a longer wait that the provider asks for counts", async () => {
    const retryAfter = Duration.seconds(30);
    const models = timed(
      failed(new AiError.RateLimitError({ retryAfter })),
      answered,
    );

    await runInTestTime(models.layer, askOnce);

    expect(waitsOf(models.seconds)).toEqual([30]);
  });

  test("each send has its own events", async () => {
    const events = makeFakeRunEvents();
    const models = timed(failed(new AiError.RateLimitError({})), answered);

    await runInTestTime(models.layer, askOnce, events);

    expect(events.recorded.map(({ _tag }) => _tag)).toEqual([
      "RequestStarted",
      "RequestFailed",
      "RequestStarted",
      "RequestEnded",
    ]);
  });

  test("a wait of hours fails the request at once", async () => {
    const retryAfter = Duration.hours(3);
    const models = timed(failed(new AiError.RateLimitError({ retryAfter })));

    expect(await runInTestTime(models.layer, askOnceError())).toBe(
      "ModelFailed",
    );
    expect(models.seconds).toHaveLength(1);
  });

  test("an error that cannot go away is not sent again", async () => {
    const reasons = [
      new AiError.AuthenticationError({ kind: "InvalidKey" }),
      new AiError.InvalidRequestError({ description: "bad" }),
    ];

    for (const reason of reasons) {
      const models = timed(failed(reason));

      expect(await runInTestTime(models.layer, askOnceError())).toBe(
        "ModelFailed",
      );
      expect(models.seconds).toHaveLength(1);
    }
  });

  test("a content filter refuses the reply, and no call runs", async () => {
    const filtered = Effect.succeed(
      fakeReply({ calls: [lookAt("a")], finishReason: "content-filter" }),
    );

    for (const send of [refused, filtered]) {
      const looks: Array<string> = [];
      const models = timed(send);

      const error = await run(models.layer, askOnceError(), {
        look: (at) => Effect.sync(() => `${looks.push(at)}`),
      });

      expect(error).toBe("ReplyRefused");
      expect(models.seconds).toHaveLength(1);
      expect(looks).toEqual([]);
    }
  });

  test.each([
    ["ModelFailed", new AiError.InvalidRequestError({ description: "bad" })],
    ["ConversationTooLong", conversationTooLong("bad")],
  ] as const)(
    "a resumed run keeps %s, and the conversation continues",
    async (tag, reason) => {
      const models = timed(failed(reason), answered);
      const errors: Array<Agent.AskError> = [];
      const body: Body = Effect.gen(function* () {
        const conversation = yield* start;
        const error = yield* conversation
          .ask({ name: "first", prompt: "One" })
          .pipe(Effect.flip);
        errors.push(error);

        yield* DurableDeferred.await(gate);
        return yield* conversation.ask({ name: "second", prompt: "Two" });
      }).pipe(Effect.orDie);

      expect(await runThroughGate(models.layer, body)).toEqual({ count: 1 });

      expect(errors).toHaveLength(2);
      expect(errors[1]).toEqual(errors[0]!);
      expect(errors[0]).toMatchObject({
        _tag: tag,
        agent: "helper",
        reason: expect.stringContaining("bad"),
      });
      expect(models.requests).toHaveLength(2);
      expect(rolesOf(models.requests[1])).toEqual(["system", "user", "user"]);
    },
  );
});

describe("tools", () => {
  test("read-only tools run in parallel, with results in call order", async () => {
    const models = scripted(
      { calls: [lookAt("a"), lookAt("b")] },
      { calls: [answer(1)] },
    );
    const secondRan = Deferred.makeUnsafe<void>();

    // The first call can end only after the second one.
    await run(models.layer, askOnce, {
      look: (at) =>
        (at === "a"
          ? Deferred.await(secondRan)
          : Deferred.succeed(secondRan, undefined)
        ).pipe(Effect.as(at)),
    });

    expect(lastResults(models.requests[1]).map(({ result }) => result)).toEqual(
      ["a", "b"],
    );
  });

  test("other tools run one after the other, also beside a read-only tool", async () => {
    const models = scripted(
      { calls: [changeTo("a"), lookAt("b"), changeTo("c")] },
      { calls: [answer(1)] },
    );
    const events: Array<string> = [];
    const record = (name: string) =>
      Effect.gen(function* () {
        events.push(`start ${name}`);
        yield* Effect.sleep("10 millis");
        events.push(`end ${name}`);
        return name;
      });

    await run(models.layer, askOnce, { look: record, change: record });

    expect(events).toEqual([
      "start a",
      "end a",
      "start b",
      "end b",
      "start c",
      "end c",
    ]);
  });

  test("tools that change something never run in parallel", async () => {
    const put = Tool.make("put").annotate(Tool.Idempotent, true);
    const writer = Agent.make("writer", {
      instructions: "Put twice.",
      tools: [put],
      output: Schema.Struct({}),
      maxTurns: 2,
    });
    const models = scripted(
      {
        calls: [
          { name: "put", params: {} },
          { name: "put", params: {} },
        ],
      },
      { calls: [{ name: "answer", params: {} }] },
    );
    const events: Array<string> = [];

    const handlers = Toolkit.make(put).toLayer({
      put: () =>
        Effect.gen(function* () {
          events.push("start");
          yield* Effect.sleep("10 millis");
          events.push("end");
        }),
    });
    const body: Body = Effect.gen(function* () {
      const conversation = yield* writer.start({ model: "radius/model-a" });
      return yield* conversation.ask({ name: "first", prompt: "Begin." });
    }).pipe(Effect.provide(handlers), Effect.orDie);

    await run(models.layer, body);

    expect(events).toEqual(["start", "end", "start", "end"]);
  });

  test("a call with the name of an object method is a failure for the agent", async () => {
    const names = ["constructor", "toString", "__proto__"];
    const models = scripted(
      { calls: names.map((name) => ({ name, params: {} })) },
      { calls: [answer(1)] },
    );

    expect(await run(models.layer, askOnce)).toEqual({ count: 1 });
    expect(lastResults(models.requests[1])).toEqual(
      names.map((name) => ({
        name,
        isFailure: true,
        result: expect.stringContaining(name),
      })),
    );
  });

  test("a tool that interrupts itself runs once", async () => {
    let runs = 0;
    const models = scripted({ calls: [changeTo("a")] });
    const ended = run(models.layer, askOnce, {
      change: () =>
        Effect.suspend(() => {
          runs++;
          return Effect.interrupt;
        }),
    });

    await ended.then(
      () => undefined,
      () => undefined,
    );
    expect(runs).toBe(1);
  });

  test("the agent gets the failures of its calls", async () => {
    const models = scripted(
      {
        calls: [
          { name: "missing", params: {} },
          { name: "look", params: { at: 1 } },
          changeTo("x"),
        ],
      },
      { calls: [answer(1)] },
    );

    const result = await run(models.layer, askOnce, {
      change: () => Effect.fail(new Refused({ reason: "closed" })),
    });

    expect(result).toEqual({ count: 1 });
    expect(lastResults(models.requests[1])).toEqual([
      {
        name: "missing",
        isFailure: true,
        result: expect.stringContaining("missing"),
      },
      { name: "look", isFailure: true, result: expect.stringContaining("at") },
      {
        name: "change",
        isFailure: true,
        result: { _tag: "Refused", reason: "closed" },
      },
    ]);
  });

  test("some names and approvals are refused", () => {
    const agentWith = (tool: Tool.Any) => () =>
      Agent.make("other", {
        instructions: "",
        tools: [tool],
        output: Schema.Struct({}),
        maxTurns: 1,
      });

    expect(agentWith(Tool.make("answer"))).toThrow('"answer"');
    expect(agentWith(Tool.make("bash"))).toThrow('"bash"');
    expect(agentWith(Tool.make("compress"))).toThrow('"compress"');
    expect(agentWith(Tool.make("restore"))).toThrow('"restore"');
    expect(agentWith(Tool.make("pay", { needsApproval: true }))).toThrow(
      "approval",
    );
  });
});

const gate = DurableDeferred.make("gate");

/** Opens the gate after the run suspended. */
function runThroughGate(
  models: Layer.Layer<Models, Config.ConfigError>,
  body: Body,
  handlers?: Handlers,
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const executionId = yield* Run.execute(
        { id: "run-1" },
        { discard: true },
      );
      const isSuspended = Run.poll(executionId).pipe(
        Effect.map(
          (state) => Option.isSome(state) && state.value._tag === "Suspended",
        ),
      );
      while (!(yield* isSuspended)) yield* Effect.sleep("5 millis");

      const token = DurableDeferred.tokenFromExecutionId(gate, {
        workflow: Run,
        executionId,
      });
      yield* DurableDeferred.succeed(gate, { token, value: undefined });

      return yield* Run.execute({ id: "run-1" });
    }).pipe(
      Effect.provide(environment(models, body, handlers)),
      Effect.timeout("4 seconds"),
    ),
  );
}

test("two conversations cannot use the same agent and request name", async () => {
  const models = scripted({ calls: [answer(1)] });
  const askAgain = Effect.andThen(askOnce, askOnce);

  await expect(run(models.layer, askAgain)).rejects.toThrow(
    'The workflow used the request "first" to the agent "helper" twice',
  );
  expect(models.requests).toHaveLength(1);
});

test("a resumed run repeats no saved request or tool", async () => {
  const looks: Array<string> = [];
  const models = scripted(
    { calls: [lookAt("a")] },
    { calls: [answer(1)] },
    { calls: [answer(2)] },
  );
  const body: Body = Effect.gen(function* () {
    const conversation = yield* start;
    yield* conversation.ask({ name: "first", prompt: "One" });
    yield* DurableDeferred.await(gate);
    return yield* conversation.ask({ name: "second", prompt: "Two" });
  }).pipe(Effect.orDie);

  const result = await runThroughGate(models.layer, body, {
    look: (at) => Effect.sync(() => `${looks.push(at)}`),
  });

  expect(result).toEqual({ count: 2 });
  expect(looks).toEqual(["a"]);
  expect(models.requests).toHaveLength(3);

  const [, before, after] = models.requests;
  expect(after?.sessionId).toBe(before!.sessionId);
  expect(messagesOf(after).slice(0, messagesOf(before).length)).toEqual([
    ...messagesOf(before),
  ]);
});

describe("compaction", () => {
  const worker = Agent.make("worker", {
    instructions: "Read a lot.",
    tools: [look, change],
    output: Schema.Struct({ count: Schema.Int }),
    maxTurns: 40,
  });

  /** `look` returns as many tokens as its input says. */
  const longLooks: Handlers = {
    look: (tokens) => Effect.succeed("x".repeat(Number(tokens) * 4)),
  };
  const longLook = { calls: [lookAt("6000")] };
  const looks = (count: number) =>
    Array.from({ length: count }, () => longLook);

  const compress = (
    ...ranges: ReadonlyArray<readonly [number, number, string?]>
  ) => ({
    name: "compress",
    params: {
      ranges: ranges.map(([first, last, summary = "All is fine."]) => ({
        first,
        last,
        summary,
      })),
    },
  });

  const asking = (...names: ReadonlyArray<string>): Body =>
    Effect.gen(function* () {
      const conversation = yield* worker.start({ model: "radius/model-a" });
      for (const name of names)
        yield* conversation.ask({ name, prompt: `Prompt ${name}` });
      return null;
    }).pipe(Effect.orDie);

  const turnOf = (message: Prompt.Message) =>
    (message.options["segno"] as { turn: number } | undefined)?.turn;

  /** Each message in short: its role, its text or the number of its turn. */
  const shapeOf = (request: FakeRequest | undefined) =>
    messagesOf(request).map((message) => {
      if (message.role === "tool") return turnOf(message);
      if (message.role !== "user") return message.role;

      return message.content
        .map((part) => (part.type === "text" ? part.text : part.type))
        .join("")
        .split("\n")[0];
    });

  const noteOf = (turns: string, summaryTurn: number) =>
    `Segno folded ${turns}. The summary is in the call of \`compress\` in turn ${summaryTurn}.`;

  const turns = (first: number, last: number) =>
    Array.from({ length: last - first + 1 }, (_, index) => [
      "assistant",
      first + index,
    ]).flat();

  const expectPairs = (request: FakeRequest) => {
    const calls = messagesOf(request).flatMap((message) =>
      message.role === "assistant"
        ? message.content.flatMap((part) =>
            part.type === "tool-call" ? [part.id] : [],
          )
        : [],
    );
    const results = messagesOf(request).flatMap((message) =>
      message.role === "tool"
        ? message.content.flatMap((part) =>
            part.type === "tool-result" ? [part.id] : [],
          )
        : [],
    );

    expect(results).toEqual(calls);
  };

  test("only the reasoning from before the fold is stale", async () => {
    const models = scripted(
      ...looks(5),
      { calls: [compress([1, 2, "Read both files."])] },
      ...looks(1),
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    const stale = messagesOf(models.requests[7])
      .filter((message) => message.role === "assistant")
      .map((message) => hasStaleReasoning(message));
    // The turns 3 to 7. The model wrote the summary in turn 6.
    expect(stale).toEqual([true, true, true, true, false]);
  });

  test("a note replaces the folded turns, and the rest stays", async () => {
    const models = scripted(
      ...looks(5),
      { calls: [compress([1, 2, "Read both files."])] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    const before = messagesOf(models.requests[5]);
    const after = messagesOf(models.requests[6]);
    expect(shapeOf(models.requests[6])).toEqual([
      "system",
      "Prompt one",
      noteOf("turns 1 to 2", 6),
      ...turns(3, 6),
    ]);
    expect(after.slice(0, 2)).toEqual(before.slice(0, 2));
    expect(after.slice(3, 9)).toEqual(
      before.slice(6).map((message) => withStaleReasoning(message)),
    );
    expect(JSON.stringify(after).split("Read both files.")).toHaveLength(2);
    expect(lastResults(models.requests[6])).toEqual([
      {
        name: "compress",
        isFailure: false,
        result: "Segno folded turns 1 to 2.",
      },
    ]);
    for (const request of models.requests) expectPairs(request);
  });

  test("without a fold, each request begins with the one before it", async () => {
    const models = scripted(...looks(2), { calls: [answer(1)] }, longLook, {
      calls: [answer(1)],
    });

    await run(models.layer, asking("one", "two"), longLooks);

    models.requests.slice(1).forEach((request, index) => {
      const before = messagesOf(models.requests[index]);
      expect(messagesOf(request).slice(0, before.length)).toEqual([...before]);
    });
    expect(shapeOf(models.requests[4])).toEqual([
      "system",
      "Prompt one",
      ...turns(1, 3),
      "Prompt two",
      ...turns(4, 4),
    ]);
  });

  test("a request of the workflow inside a fold stays", async () => {
    const models = scripted(
      ...looks(3),
      { calls: [answer(1)] },
      ...looks(3),
      { calls: [compress([1, 4])] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one", "two"), longLooks);

    expect(shapeOf(models.requests[8])).toEqual([
      "system",
      "Prompt one",
      noteOf("turns 1 to 4", 8),
      "Prompt two",
      ...turns(5, 8),
    ]);
  });

  test.each([
    ["no range", [], "list of ranges is empty"],
    ["a wrong order", [[2, 1]], "first turn 2 is after 1"],
    ["a turn before the first", [[0, 1]], "turns from 1 to 2"],
    ["a recent turn", [[1, 3]], "turns from 1 to 2"],
    [
      "an overlap",
      [
        [1, 2],
        [2, 2],
      ],
      "overlap",
    ],
    ["an empty summary", [[1, 2, " "]], "is empty"],
    ["a long summary", [[1, 1, "x".repeat(25_000)]], "must be shorter"],
    [
      "one valid range",
      [
        [1, 1],
        [3, 3],
      ],
      "cannot fold turn 3",
    ],
    ["half a turn", [[1, 1.5]], "integer"],
  ] as ReadonlyArray<
    [string, ReadonlyArray<[number, number, string?]>, string]
  >)("%s folds nothing", async (_, ranges, reason) => {
    const models = scripted(
      ...looks(5),
      { calls: [compress(...ranges)] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    const [result] = lastResults(models.requests[6]);
    expect(result).toMatchObject({ name: "compress", isFailure: true });
    expect(result?.result).toContain(reason);
    expect(shapeOf(models.requests[6])).toEqual([
      "system",
      "Prompt one",
      ...turns(1, 6),
    ]);
  });

  test("a range with a part of an earlier fold folds nothing", async () => {
    const models = scripted(
      ...looks(6),
      { calls: [compress([1, 2])] },
      { calls: [compress([2, 3])] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    const [result] = lastResults(models.requests[8]);
    expect(result?.result).toContain("only a part of the earlier fold");
    expect(shapeOf(models.requests[8])).toEqual([
      "system",
      "Prompt one",
      noteOf("turns 1 to 2", 7),
      ...turns(3, 8),
    ]);
  });

  test("a fold needs more than three finished turns", async () => {
    const models = scripted(
      ...looks(3),
      { calls: [compress([1, 1])] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    const [result] = lastResults(models.requests[4]);
    expect(result?.isFailure).toBe(true);
    expect(result?.result).toContain("cannot fold a turn yet");
  });

  test("folded turns do not count for the size of a range", async () => {
    const models = scripted(
      ...looks(5),
      { calls: [compress([1, 2])] },
      { calls: [compress([1, 2])] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    const [result] = lastResults(models.requests[7]);
    expect(result?.isFailure).toBe(true);
    expect(result?.result).toContain("about 0 tokens");
    expect(shapeOf(models.requests[7])).toEqual([
      "system",
      "Prompt one",
      noteOf("turns 1 to 2", 6),
      ...turns(3, 7),
    ]);
  });

  test("a range needs 5,000 tokens", async () => {
    const resultFor = async (tokens: number) => {
      const models = scripted(
        { calls: [lookAt(String(tokens - 5))], outputTokens: 5 },
        ...looks(3),
        { calls: [compress([1, 1])] },
        { calls: [answer(1)] },
      );
      await run(models.layer, asking("one"), longLooks);

      return lastResults(models.requests[5])[0];
    };

    expect((await resultFor(5_000))?.isFailure).toBe(false);
    const refused = await resultFor(4_999);
    expect(refused?.isFailure).toBe(true);
    expect(refused?.result).toContain("at least 5000");
  });

  test("a result that is not text counts with its size as JSON", async () => {
    const models = scripted(
      { calls: [changeTo("main")] },
      ...looks(3),
      { calls: [compress([1, 1])] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), {
      ...longLooks,
      change: () => Effect.fail(new Refused({ reason: "x".repeat(24_000) })),
    });

    expect(lastResults(models.requests[5])[0]?.isFailure).toBe(false);
  });

  test("all calls of `compress` in one reply count", async () => {
    const models = scripted(
      ...looks(6),
      { calls: [compress([1, 1]), compress([3, 3])] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    expect(shapeOf(models.requests[7])).toEqual([
      "system",
      "Prompt one",
      noteOf("turn 1", 7),
      ...turns(2, 2),
      noteOf("turn 3", 7),
      ...turns(4, 7),
    ]);
  });

  test("tools beside `compress` run in parallel and keep their index", async () => {
    const models = scripted(
      { calls: [compress([1, 1]), lookAt("a"), lookAt("b")] },
      { calls: [answer(1)] },
    );
    const events = makeFakeRunEvents();
    const secondRan = Deferred.makeUnsafe<void>();
    // The first call can end only after the second one.
    const look = (at: string) =>
      at === "a"
        ? Deferred.await(secondRan).pipe(Effect.as("a"))
        : Deferred.succeed(secondRan, undefined).pipe(Effect.as("b"));

    await Effect.runPromise(
      Run.execute({ id: "run-1" }).pipe(
        Effect.provide(
          environment(models.layer, asking("one"), { look }, events),
        ),
        Effect.timeout("4 seconds"),
      ),
    );

    const indexes = events.recorded.flatMap((event) =>
      event._tag === "ToolEnded" ? [event.index] : [],
    );
    expect(new Set(indexes)).toEqual(new Set([1, 2]));
  });

  test("an interrupted turn leaves no fold", async () => {
    const models = scripted(
      ...looks(5),
      { calls: [compress([1, 2]), lookAt("wait")] },
      { calls: [answer(2)] },
    );
    const isRunning = Deferred.makeUnsafe<void>();
    const canEnd = Deferred.makeUnsafe<void>();
    const body: Body = Effect.gen(function* () {
      const conversation = yield* worker.start({ model: "radius/model-a" });
      const first = yield* conversation
        .ask({ name: "one", prompt: "Prompt one" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(isRunning);
      first.interruptUnsafe();
      yield* Deferred.succeed(canEnd, undefined);
      yield* Fiber.await(first);

      return yield* conversation.ask({ name: "two", prompt: "Prompt two" });
    }).pipe(Effect.orDie);

    const result = await run(models.layer, body, {
      look: (tokens) =>
        tokens === "wait"
          ? Deferred.succeed(isRunning, undefined).pipe(
              Effect.andThen(Deferred.await(canEnd)),
              Effect.as("done"),
            )
          : Effect.succeed("x".repeat(Number(tokens) * 4)),
    });

    expect(result).toEqual({ count: 2 });
    expect(shapeOf(models.requests[6])).toEqual([
      "system",
      "Prompt one",
      ...turns(1, 5),
      "Prompt two",
    ]);
  });

  test("the tokens of a cut-off reply do not count", async () => {
    const long = { ...longLook, outputTokens: 20_000 };
    const short = { calls: [lookAt("1")], outputTokens: 20_000 };
    const isFailure = async (first: Reply) => {
      const models = scripted(
        first,
        ...looks(3),
        { calls: [compress([1, 1])] },
        { calls: [answer(1)] },
      );
      await run(models.layer, asking("one"), longLooks);

      return lastResults(models.requests[5])[0]?.isFailure;
    };

    expect(await isFailure({ ...long, finishReason: "length" })).toBe(true);
    expect(await isFailure(short)).toBe(false);
  });

  test("a fold beside other calls holds, and the results keep their order", async () => {
    for (const other of [lookAt("1"), answer(1)]) {
      const models = scripted(
        ...looks(5),
        { calls: [compress([1, 2]), other] },
        { calls: [answer(1)] },
      );

      await run(models.layer, asking("one"), longLooks);

      expect(lastResults(models.requests[6])).toMatchObject([
        { name: "compress", isFailure: false },
        { name: other.name, isFailure: other.name === "answer" },
      ]);
      expect(shapeOf(models.requests[6])).toContain(noteOf("turns 1 to 2", 6));
    }
  });

  test("a cut-off reply folds nothing", async () => {
    const models = scripted(
      ...looks(5),
      { calls: [compress([1, 2])], finishReason: "length" },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    expect(shapeOf(models.requests[6]).slice(0, 12)).toEqual([
      "system",
      "Prompt one",
      ...turns(1, 5),
    ]);
  });

  test("a later fold replaces an earlier one that it contains", async () => {
    const models = scripted(
      ...looks(5),
      { calls: [compress([1, 2])] },
      ...looks(3),
      { calls: [compress([1, 6])] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    expect(shapeOf(models.requests[10])).toEqual([
      "system",
      "Prompt one",
      noteOf("turns 1 to 6", 10),
      ...turns(7, 10),
    ]);
  });

  test("a later fold of only the summary keeps the earlier note", async () => {
    const models = scripted(
      ...looks(5),
      { calls: [compress([1, 2])], outputTokens: 6_000 },
      ...looks(3),
      { calls: [compress([6, 6])] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    expect(shapeOf(models.requests[10])).toEqual([
      "system",
      "Prompt one",
      noteOf("turns 1 to 2", 6),
      ...turns(3, 5),
      noteOf("turn 6", 10),
      ...turns(7, 10),
    ]);
  });

  const restore = (turn: number) => ({ name: "restore", params: { turn } });

  test("a folded turn can be read again and stays folded", async () => {
    const models = scripted(
      { ...longLook, text: "First, the notes." },
      ...looks(4),
      { calls: [compress([1, 2])] },
      { calls: [restore(1)] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    expect(lastResults(models.requests[7])).toEqual([
      {
        name: "restore",
        isFailure: false,
        result: [
          { type: "text", text: "First, the notes." },
          { type: "tool-call", name: "look", params: { at: "6000" } },
          {
            type: "tool-result",
            name: "look",
            isFailure: false,
            result: "x".repeat(24_000),
          },
        ],
      },
    ]);
    expect(shapeOf(models.requests[7])).toEqual([
      "system",
      "Prompt one",
      noteOf("turns 1 to 2", 6),
      ...turns(3, 7),
    ]);
  });

  test("a restored turn has its summary, but no reasoning", async () => {
    const replies = [
      ...looks(5).map((reply) => fakeReply(reply)),
      [
        {
          type: "reasoning" as const,
          text: "A secret thought",
          metadata: { radius: { signature: "a-signature" } },
        },
        ...fakeReply({ calls: [compress([1, 2, "Read both files."])] }),
      ],
      ...looks(3).map((reply) => fakeReply(reply)),
      fakeReply({ calls: [compress([1, 6, "Read six files."])] }),
      fakeReply({ calls: [restore(6)] }),
      fakeReply({ calls: [answer(1)] }),
    ];
    const models = makeFakeModels(() => Effect.succeed(replies.shift()!));

    await run(models.layer, asking("one"), longLooks);

    const [result] = lastResults(models.requests[11]);
    const text = JSON.stringify(result);
    expect(result?.isFailure).toBe(false);
    expect(text).toContain("Read both files.");
    expect(text).not.toContain("A secret thought");
    expect(text).not.toContain("a-signature");
  });

  test("a turn that is not folded cannot be restored", async () => {
    const models = scripted(
      ...looks(1),
      { calls: [restore(1), restore(99)] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    expect(lastResults(models.requests[2])).toEqual([
      { name: "restore", isFailure: true, result: "Turn 1 is not folded." },
      { name: "restore", isFailure: true, result: "Turn 99 is not folded." },
    ]);
  });

  const SUGGESTION = "This message is from Segno";

  const suggestionsIn = (request: FakeRequest | undefined) =>
    messagesOf(request).flatMap((message) =>
      message.role === "user"
        ? message.content.flatMap((part) =>
            part.type === "text" && part.text.startsWith(SUGGESTION)
              ? [part.text]
              : [],
          )
        : [],
    );

  /** The numbers of suggestions in each request. */
  const suggestionCounts = (models: ReturnType<typeof scripted>) =>
    models.requests.map((request) => suggestionsIn(request).length);

  const look7 = { calls: [lookAt("7000")] };
  const looks7 = (count: number) => Array.from({ length: count }, () => look7);

  test("Segno suggests a fold after 50,000 tokens, and the agent can follow it", async () => {
    const models = scripted(
      ...looks7(8),
      { calls: [compress([1, 5])] },
      ...looks7(4),
      { calls: [compress([6, 10])] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    expect(suggestionCounts(models)).toEqual([
      ...Array.from({ length: 8 }, () => 0),
      ...Array.from({ length: 6 }, () => 1),
      0,
    ]);
    const text = lastText(models.requests[8]);
    expect(text).toContain("- Turns 1 to 5: about 35,000 tokens\n");
    expect(text).not.toContain("xxx");
    expect(lastResults(models.requests[9])[0]?.isFailure).toBe(false);
    expect(suggestionsIn(models.requests[13])).toEqual([text]);
  });

  test("an ignored suggestion comes again after another 50,000 tokens", async () => {
    const models = scripted(...looks7(16), { calls: [answer(1)] });

    await run(models.layer, asking("one"), longLooks);

    expect(suggestionCounts(models)).toEqual([
      ...Array.from({ length: 8 }, () => 0),
      ...Array.from({ length: 8 }, () => 1),
      2,
    ]);
    expect(lastText(models.requests[16])).toContain(
      "- Turns 1 to 13: about 91,000 tokens\n",
    );
  });

  test("after a fold, the growth counts from the turn of the fold", async () => {
    const models = scripted(
      ...looks7(6),
      { calls: [compress([1, 3])] },
      ...looks7(8),
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    expect(suggestionCounts(models)).toEqual([
      ...Array.from({ length: 15 }, () => 0),
      1,
    ]);
    expect(lastText(models.requests[15])).toContain("- Turns 4 to 12: about");
  });

  test("a suggestion has only ranges that `compress` accepts", async () => {
    const models = scripted(
      ...looks7(6),
      { calls: [compress([2, 3])] },
      { calls: [lookAt("100")] },
      ...looks7(8),
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    const lines = lastText(models.requests[16])
      .split("\n")
      .filter((line) => line.startsWith("- Turn"));
    expect(lines).toEqual([
      "- Turn 1: about 7,000 tokens",
      expect.stringMatching(/^- Turns 4 to 13: about/),
    ]);
  });

  test("a suggestion leaves out a range that is too small", async () => {
    const models = scripted(
      { calls: [lookAt("100")] },
      ...looks7(6),
      { calls: [compress([2, 4])] },
      ...looks7(8),
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    const text = lastText(models.requests[16]);
    expect(text).toContain("- Turns 5 to 13: about");
    expect(text).not.toContain("- Turn 1:");
  });

  test("a restored turn has no message from Segno", async () => {
    const models = scripted(
      ...looks7(8),
      ...looks7(3),
      { calls: [compress([1, 8])] },
      { calls: [restore(8)] },
      { calls: [answer(1)] },
    );

    await run(models.layer, asking("one"), longLooks);

    expect(suggestionCounts(models)[8]).toBe(1);
    const [result] = lastResults(models.requests[13]);
    expect(result?.isFailure).toBe(false);
    expect(JSON.stringify(result)).not.toContain(SUGGESTION);
  });

  test("a suggestion waits until a turn can be folded", async () => {
    const huge = { calls: [lookAt("20000")] };
    const models = scripted(huge, huge, huge, huge, { calls: [answer(1)] });

    await run(models.layer, asking("one"), longLooks);

    expect(suggestionCounts(models)).toEqual([0, 0, 0, 0, 1]);
    expect(lastText(models.requests[4])).toContain(
      "- Turn 1: about 20,000 tokens\n",
    );
  });

  test("a resumed run has the same suggestion once", async () => {
    const models = scripted(
      ...looks7(8),
      { calls: [answer(1)] },
      { calls: [answer(2)] },
    );
    const body: Body = Effect.gen(function* () {
      const conversation = yield* worker.start({ model: "radius/model-a" });
      yield* conversation.ask({ name: "one", prompt: "One" });
      yield* DurableDeferred.await(gate);
      return yield* conversation.ask({ name: "two", prompt: "Two" });
    }).pipe(Effect.orDie);

    await runThroughGate(models.layer, body, longLooks);

    const before = messagesOf(models.requests[8]);
    const after = messagesOf(models.requests[9]);
    expect(after.slice(0, before.length)).toEqual([...before]);
    expect(suggestionsIn(models.requests[9])).toHaveLength(1);
  });

  test("a resumed run has the same folds", async () => {
    const models = scripted(
      ...looks(5),
      { calls: [compress([1, 2])] },
      ...looks(3),
      { calls: [compress([1, 6])] },
      { calls: [answer(1)] },
      { calls: [answer(2)] },
    );
    const body: Body = Effect.gen(function* () {
      const conversation = yield* worker.start({ model: "radius/model-a" });
      yield* conversation.ask({ name: "one", prompt: "One" });
      yield* DurableDeferred.await(gate);
      return yield* conversation.ask({ name: "two", prompt: "Two" });
    }).pipe(Effect.orDie);

    const result = await runThroughGate(models.layer, body, longLooks);

    expect(result).toEqual({ count: 2 });
    expect(models.requests).toHaveLength(12);
    const before = messagesOf(models.requests[10]);
    const after = messagesOf(models.requests[11]);
    expect(after).toHaveLength(before.length + 3);
    expect(after.slice(0, before.length)).toEqual([...before]);
  });
});

describe("the options of a conversation", () => {
  let radius: ReturnType<typeof startFakeProvider>;
  beforeEach(() => {
    radius = startFakeProvider();
  });
  afterEach(() => radius.close());

  type StartOptions = Parameters<typeof helper.start>[0];

  const requestFor = async (options: StartOptions) => {
    radius.nextAnswers.push(
      eventStream([
        {
          type: "toolcall_end",
          contentIndex: 0,
          toolCall: {
            type: "toolCall",
            id: "1",
            name: "answer",
            arguments: { count: 1 },
          },
        },
        { type: "done", reason: "toolUse", usage },
      ]),
    );
    const models = modelsLayer({ radius: radius.url }).pipe(
      Layer.provide(modelPricesOf({})),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({ SEGNO_RADIUS_API_KEY: "secret-key" }),
        ),
      ),
    );
    const body: Body = Effect.gen(function* () {
      const conversation = yield* helper.start(options);
      return yield* conversation.ask({ name: "first", prompt: "Count." });
    }).pipe(Effect.orDie);

    await run(models, body);

    return radius.requests.at(-1)?.body;
  };

  test("the defaults are medium thinking and a short cache", async () => {
    expect(await requestFor({ model: "radius/model-b" })).toMatchObject({
      model: "model-b",
      options: { reasoning: "medium", cacheRetention: "short" },
    });
  });

  test("the workflow can choose both", async () => {
    for (const promptCache of ["short", "long", "none"] as const) {
      const request = await requestFor({
        model: "radius/model-a",
        thinking: "high",
        promptCache,
      });

      expect(request.options).toMatchObject({
        reasoning: "high",
        cacheRetention: promptCache,
      });
    }
  });
});
