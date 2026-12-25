import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type Config,
  ConfigProvider,
  Deferred,
  Effect,
  Layer,
  Option,
  Schema,
} from "effect";
import { type Prompt, Tool, Toolkit } from "effect/ai";
import { DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import { ProcessWorker, ProcessWorkerId } from "../process-worker-service.ts";
import { eventStream, startFakeRadius, usage } from "../testing/radius.ts";
import * as Agent from "./agent.ts";
import { type FakeRequest, fakeReply, makeFakeModels } from "./fake-models.ts";
import type { Models } from "./models.ts";
import { radiusModelsLayer } from "./radius-models.ts";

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
  | ProcessWorker
  | Tool.HandlersFor<Toolkit.Tools<typeof toolkit>>
  | WorkflowEngine.WorkflowEngine
  | WorkflowEngine.WorkflowInstance
>;

const environment = (
  models: Layer.Layer<Models, Config.ConfigError>,
  body: Body,
  handlers: Handlers = {},
) => {
  const services = Layer.mergeAll(
    models,
    Layer.succeed(ProcessWorker, { id: ProcessWorkerId.make("worker-1") }),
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

const start = helper.start({ model: "model-a" });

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
      "look",
    ]);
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
    expect(lastText(models.requests[1])).toBe("Two");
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
    expect(agentWith(Tool.make("pay", { needsApproval: true }))).toThrow(
      "approval",
    );
  });
});

test("a resumed run repeats no saved request or tool", async () => {
  const gate = DurableDeferred.make("gate");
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

  const result = await Effect.runPromise(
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
      Effect.provide(
        environment(models.layer, body, {
          look: (at) => Effect.sync(() => `${looks.push(at)}`),
        }),
      ),
      Effect.timeout("4 seconds"),
    ),
  );

  expect(result).toEqual({ count: 2 });
  expect(looks).toEqual(["a"]);
  expect(models.requests).toHaveLength(3);

  const [, before, after] = models.requests;
  expect(after?.sessionId).toBe(before!.sessionId);
  expect(messagesOf(after).slice(0, messagesOf(before).length)).toEqual([
    ...messagesOf(before),
  ]);
});

describe("the options of a conversation", () => {
  let radius: ReturnType<typeof startFakeRadius>;
  beforeEach(() => {
    radius = startFakeRadius();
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
    const models = radiusModelsLayer({ url: radius.url }).pipe(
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
    expect(await requestFor({ model: "model-b" })).toMatchObject({
      model: "model-b",
      options: { reasoning: "medium", cacheRetention: "short" },
    });
  });

  test("the workflow can choose both", async () => {
    for (const promptCache of ["short", "long", "none"] as const) {
      const request = await requestFor({
        model: "model-a",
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
