import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ConfigProvider, Duration, Effect, Layer, Schema } from "effect";
import { type AiError, Prompt, Tool, Toolkit } from "effect/ai";
import { checkModelsContract } from "../testing/models-contract.ts";
import { eventStream, startFakeRadius, usage } from "../testing/radius.ts";
import { fakeReply, makeFakeModels } from "./fake-models.ts";
import { type ConversationOptions, Models, Thinking } from "./models.ts";
import { radiusModelsLayer } from "./radius-models.ts";

const tools = Toolkit.make(
  Tool.make("echo", {
    description: "Returns the text",
    parameters: Schema.Struct({ text: Schema.String }),
    success: Schema.String,
  }),
);

const PromptJson = Schema.fromJsonString(Prompt.Prompt);
const throughJson = (prompt: Prompt.Prompt) =>
  Schema.decodeSync(PromptJson)(Schema.encodeSync(PromptJson)(prompt));

const question = Prompt.make([
  { role: "system", content: "Be short." },
  { role: "user", content: "Hello" },
]);

const done = { type: "done", reason: "stop", usage };
const textEnd = { type: "text_end", contentIndex: 0, content: "Hi" };
const echoCall = {
  type: "toolcall_end",
  contentIndex: 0,
  toolCall: {
    type: "toolCall",
    id: "1",
    name: "echo",
    arguments: { text: "a" },
  },
};

let radius: ReturnType<typeof startFakeRadius>;
beforeEach(() => {
  radius = startFakeRadius();
});
afterEach(() => radius.close());

const settings = {
  SEGNO_RADIUS_API_KEY: "secret-key",
  SEGNO_AGENT_MODELS: JSON.stringify({ worker: "model-a" }),
};

const layerWith = (env: Record<string, string>, url = radius.url) =>
  radiusModelsLayer({ url }).pipe(
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
  );

interface AskOptions extends Partial<ConversationOptions> {
  readonly agent?: string;
  readonly prompt?: Prompt.Prompt;
  readonly env?: Record<string, string>;
  readonly url?: string;
}

const ask = ({
  agent = "worker",
  prompt = question,
  env = settings,
  url,
  ...options
}: AskOptions = {}) =>
  Effect.gen(function* () {
    const models = yield* Models;
    const { languageModel } = yield* models.ofAgent(agent, {
      thinking: "medium",
      promptCache: "short",
      sessionId: "session-1",
      ...options,
    });

    return yield* languageModel.generateText({
      prompt,
      toolkit: tools,
      disableToolCallResolution: true,
      toolCallValidation: "deferred",
    });
  }).pipe(Effect.provide(layerWith(env, url)));

const reply = (options?: AskOptions) => Effect.runPromise(ask(options));

const failureOf = (options?: AskOptions): Promise<AiError.AiError> =>
  Effect.runPromise(
    ask(options).pipe(
      Effect.flip,
      Effect.filterOrElse(
        (error): error is AiError.AiError => error._tag === "AiError",
        (error) => Effect.die(error),
      ),
    ),
  );

describe("a request to Radius", () => {
  test("has the key, the model, the options, the instructions and the tools", async () => {
    radius.nextAnswers.push(eventStream([textEnd, done]));

    await reply({ promptCache: "long", sessionId: "session-2" });

    const [request] = radius.requests;
    if (request === undefined) throw new Error("Radius received no request");

    expect(request.headers.get("authorization")).toBe("Bearer secret-key");
    expect(request.body.model).toBe("model-a");
    expect(request.body.options).toEqual({
      reasoning: "medium",
      cacheRetention: "long",
      sessionId: "session-2",
    });

    const [system, user] = request.body.context.messages;
    expect(system).toMatchObject({ role: "system", content: "Be short." });
    expect(system.toolsAdded).toMatchObject([
      {
        name: "echo",
        description: "Returns the text",
        parameters: { type: "object", required: ["text"] },
      },
    ]);
    expect(user).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "Hello" }],
    });
  });

  test.each([...Thinking.literals])(
    "sends the thinking level %s",
    async (thinking) => {
      radius.nextAnswers.push(eventStream([textEnd, done]));

      await reply({ thinking });

      expect(radius.requests[0]?.body.options.reasoning).toBe(thinking);
    },
  );

  test("returns the parts of an earlier reply unchanged", async () => {
    radius.nextAnswers.push(
      eventStream([
        {
          type: "thinking_end",
          contentIndex: 0,
          content: "Hm",
          contentSignature: "s-thinking",
          redacted: true,
        },
        { ...textEnd, contentIndex: 1, contentSignature: "s-text" },
        {
          type: "toolcall_end",
          contentIndex: 2,
          toolCall: {
            ...echoCall.toolCall,
            thoughtSignature: "s-call",
            namespace: "n",
          },
        },
        { ...done, reason: "toolUse" },
      ]),
      eventStream([textEnd, done]),
    );

    const first = await reply();
    const prompt = throughJson(
      Prompt.fromMessages([
        ...question.content,
        ...Prompt.fromResponseParts(first.content).content,
        Prompt.toolMessage({
          content: [
            Prompt.toolResultPart({
              id: "1",
              name: "echo",
              isFailure: true,
              result: "broken",
              providerExecuted: false,
            }),
          ],
        }),
      ]),
    );
    await reply({
      prompt,
      env: {
        ...settings,
        SEGNO_AGENT_MODELS: JSON.stringify({ worker: "model-b" }),
      },
    });

    const body = radius.requests[1]?.body;
    expect(body.model).toBe("model-b");
    expect(body.context.messages.slice(2)).toMatchObject([
      {
        role: "assistant",
        model: "model-a",
        stopReason: "toolUse",
        content: [
          {
            type: "thinking",
            thinking: "Hm",
            thinkingSignature: "s-thinking",
            redacted: true,
          },
          { type: "text", text: "Hi", textSignature: "s-text" },
          {
            type: "toolCall",
            id: "1",
            name: "echo",
            arguments: { text: "a" },
            thoughtSignature: "s-call",
            namespace: "n",
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "1",
        toolName: "echo",
        content: [{ type: "text", text: "broken" }],
        isError: true,
      },
    ]);
  });
});

describe("a reply from Radius", () => {
  test.each([
    ["stop", "stop"],
    ["length", "length"],
    ["toolUse", "tool-calls"],
  ])(
    "with the reason %s has its usage and its cost",
    async (reason, expected) => {
      radius.nextAnswers.push(eventStream([textEnd, { ...done, reason }]));

      const { content } = await reply();

      expect(content.find((part) => part.type === "finish")).toMatchObject({
        reason: expected,
        usage: {
          inputTokens: { uncached: 10, cacheRead: 3, cacheWrite: 2, total: 15 },
          outputTokens: { total: 5 },
        },
        metadata: { segno: { cost: 0.3 } },
      });
    },
  );

  test.each([
    ["an undeclared tool", { name: "unknown" }, { text: "a" }],
    ["invalid input", { arguments: { text: 1 } }, { text: 1 }],
    [
      "input that is not JSON",
      { arguments: {}, argumentsError: "Invalid JSON: {" },
      "Invalid JSON: {",
    ],
  ])("can call a tool with %s", async (_, change, params) => {
    const toolCall = { ...echoCall.toolCall, ...change };
    radius.nextAnswers.push(
      eventStream([
        { ...echoCall, toolCall },
        { ...done, reason: "toolUse" },
      ]),
    );

    const { content } = await reply();

    const call: unknown = content.find((part) => part.type === "tool-call");
    expect(call).toMatchObject({ id: "1", name: toolCall.name, params });
  });

  test("can have events that Segno does not use", async () => {
    radius.nextAnswers.push(
      eventStream([{ type: "start" }, { type: "new_event" }, textEnd, done]),
    );

    expect((await reply()).text).toBe("Hi");
  });
});

describe("a failed request to Radius", () => {
  afterEach(() => {
    expect(radius.requests.length).toBeLessThanOrEqual(1);
  });

  test.each([
    ["before the first block", []],
    ["after a complete block", [textEnd]],
  ])("can be repeated if the stream ends %s", async (_, events) => {
    radius.nextAnswers.push(eventStream(events));

    expect((await failureOf()).isRetryable).toBe(true);
  });

  test.each([
    ["Blocked by content_filter", "ContentPolicyError", false],
    ["The model is overloaded", "InternalProviderError", true],
    ["Your available balance is too low", "QuotaExhaustedError", false],
    ["The input has 500000 tokens", "UnknownError", false],
  ])('with the event "%s" gives %s', async (errorMessage, tag, isRetryable) => {
    radius.nextAnswers.push(
      eventStream([textEnd, { type: "error", reason: "error", errorMessage }]),
    );

    const error = await failureOf();

    expect(error.reason._tag).toBe(tag as typeof error.reason._tag);
    expect(error.isRetryable).toBe(isRetryable);
  });

  test.each([
    [401, "AuthenticationError", false],
    [400, "InvalidRequestError", false],
    [429, "RateLimitError", true],
    [500, "InternalProviderError", true],
  ])("with the status %i gives %s", async (status, tag, isRetryable) => {
    radius.nextAnswers.push(
      Response.json({ error: { message: "No", code: "no" } }, { status }),
    );

    const error = await failureOf();

    expect(error.reason._tag).toBe(tag as typeof error.reason._tag);
    expect(error.isRetryable).toBe(isRetryable);
  });

  test("keeps the time to wait", async () => {
    radius.nextAnswers.push(
      new Response("", { status: 429, headers: { "retry-after": "7" } }),
    );

    const { retryAfter } = await failureOf();

    expect(retryAfter && Duration.toSeconds(retryAfter)).toBe(7);
  });

  test("can be repeated if nothing listens", async () => {
    await radius.close();

    expect((await failureOf()).isRetryable).toBe(true);
  });

  test("names the agent and the setting if the agent has no model", async () => {
    const error = await failureOf({ agent: "reviewer" });

    expect(error.reason._tag).toBe("InvalidRequestError");
    expect(error.message).toContain("reviewer");
    expect(error.message).toContain("SEGNO_AGENT_MODELS");
  });

  test("names the setting if there is no key", async () => {
    const { reason } = await failureOf({
      env: { SEGNO_AGENT_MODELS: settings.SEGNO_AGENT_MODELS },
    });

    expect(reason).toMatchObject({
      _tag: "AuthenticationError",
      kind: "MissingKey",
    });
    expect(reason.message).toContain("SEGNO_RADIUS_API_KEY");
  });
});

describe("the contract of the models", () => {
  test("holds for Radius", async () => {
    radius.nextAnswers.push(
      eventStream([echoCall, { ...done, reason: "toolUse" }]),
      eventStream([textEnd, done]),
    );

    const cost = await Effect.runPromise(
      checkModelsContract(layerWith(settings), "worker"),
    );

    expect(cost).toBeCloseTo(0.6);
  });

  test("holds for the fake", async () => {
    const { layer, requests } = makeFakeModels(({ prompt }) =>
      Effect.succeed(
        prompt.content.some(({ role }) => role === "tool")
          ? fakeReply({ text: "segno", cost: 0.3 })
          : fakeReply({
              calls: [{ name: "echo", params: { text: "segno" } }],
              cost: 0.3,
            }),
      ),
    );

    const cost = await Effect.runPromise(checkModelsContract(layer, "worker"));

    expect(cost).toBeCloseTo(0.6);
    expect(requests).toMatchObject([
      { agent: "worker", thinking: "low", tools: ["echo"] },
      { agent: "worker", thinking: "low", tools: ["echo"] },
    ]);
  });
});
