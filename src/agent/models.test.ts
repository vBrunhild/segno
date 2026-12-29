import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ConfigProvider, Duration, Effect, Layer, Schema } from "effect";
import { type AiError, Prompt, Tool, Toolkit } from "effect/ai";
import { modelPricesOf } from "../testing/model-prices.ts";
import { checkModelsContract } from "../testing/models-contract.ts";
import {
  eventStream,
  startFakeProvider,
  usage,
} from "../testing/model-provider.ts";
import { fakeReply, makeFakeModels } from "./fake-models.ts";
import {
  type ConversationOptions,
  isConversationTooLong,
  Models,
  Thinking,
} from "./models.ts";
import { modelsLayer } from "./model-router.ts";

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

let radius: ReturnType<typeof startFakeProvider>;
beforeEach(() => {
  radius = startFakeProvider();
});
afterEach(() => radius.close());

const settings = { SEGNO_RADIUS_API_KEY: "secret-key" };

const layerWith = (env: Record<string, string>, url = radius.url) =>
  modelsLayer({ radius: url }).pipe(
    Layer.provide(modelPricesOf({})),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
  );

interface AskOptions extends Partial<ConversationOptions> {
  readonly prompt?: Prompt.Prompt;
  readonly env?: Record<string, string>;
  readonly url?: string;
}

const ask = ({
  prompt = question,
  env = settings,
  url,
  ...options
}: AskOptions = {}) =>
  Effect.gen(function* () {
    const models = yield* Models;
    const languageModel = yield* models.languageModel({
      model: "radius/model-a",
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

    await reply({
      model: "radius/model-b",
      promptCache: "long",
      sessionId: "session-2",
    });

    const [request] = radius.requests;
    if (request === undefined) throw new Error("Radius received no request");

    expect(request.headers.get("authorization")).toBe("Bearer secret-key");
    expect(request.body.model).toBe("model-b");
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
    await reply({ prompt });

    const body = radius.requests[1]?.body;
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

test("the turn of a tool message follows each of its results", async () => {
  const messageWith = (options?: Prompt.ToolMessage["options"]) =>
    Prompt.toolMessage({
      content: ["1", "2"].map((id) =>
        Prompt.toolResultPart({
          id,
          name: "echo",
          isFailure: false,
          result: `result ${id}`,
          providerExecuted: false,
        }),
      ),
      ...(options && { options }),
    });
  const contentsOf = async (message: Prompt.ToolMessage) => {
    radius.nextAnswers.push(eventStream([textEnd, done]));
    await reply({
      prompt: throughJson(Prompt.fromMessages([...question.content, message])),
    });

    const messages: ReadonlyArray<{ role: string; content: unknown }> =
      radius.requests.at(-1)?.body.context.messages;
    return messages
      .filter(({ role }) => role === "toolResult")
      .map(({ content }) => content);
  };

  const result = (id: string) => ({ type: "text", text: `result ${id}` });
  const label = { type: "text", text: "[Turn 2]" };

  expect(await contentsOf(messageWith({ segno: { turn: 2 } }))).toEqual([
    [result("1"), label],
    [result("2"), label],
  ]);
  expect(await contentsOf(messageWith())).toEqual([
    [result("1")],
    [result("2")],
  ]);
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
    [
      "Rate limit reached: input token count per minute exceeds 30000",
      "InternalProviderError",
      true,
    ],
  ])('with the event "%s" gives %s', async (errorMessage, tag, isRetryable) => {
    radius.nextAnswers.push(
      eventStream([textEnd, { type: "error", reason: "error", errorMessage }]),
    );

    const error = await failureOf();

    expect(error.reason._tag).toBe(tag as typeof error.reason._tag);
    expect(error.isRetryable).toBe(isRetryable);
  });

  test.each([
    "prompt is too long: 213462 tokens > 200000 maximum",
    "Your input exceeds the context window of this model",
    "This model's maximum context length is 131072 tokens",
    "Unhandled stop reason: model_context_window_exceeded",
    "prompt token count of 130000 exceeds the limit of 128000",
    "input length and `max_tokens` exceed context limit: 198000 + 8192 > 200000",
    "Range of input length should be [1, 129024]",
    "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)",
  ])('with the event "%s" is too long', async (errorMessage) => {
    radius.nextAnswers.push(
      eventStream([{ type: "error", reason: "error", errorMessage }]),
    );

    const error = await failureOf();

    expect(isConversationTooLong(error.reason)).toBe(true);
    expect(error.isRetryable).toBe(false);
  });

  test.each([
    [400, "prompt is too long: 213462 tokens > 200000 maximum", true],
    [413, "No", true],
    [400, "No", false],
    [429, "prompt is too long: 213462 tokens > 200000 maximum", false],
  ])(
    'with the status %i and the message "%s" is too long: %s',
    async (status, message, expected) => {
      radius.nextAnswers.push(
        Response.json({ error: { message } }, { status }),
      );

      const { reason } = await failureOf();

      expect(isConversationTooLong(reason)).toBe(expected);
    },
  );

  test("with the status 413 and no JSON is too long", async () => {
    radius.nextAnswers.push(new Response("<html>", { status: 413 }));

    expect(isConversationTooLong((await failureOf()).reason)).toBe(true);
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

  test("names the setting if there is no key", async () => {
    const { reason } = await failureOf({ env: {} });

    expect(reason).toMatchObject({
      _tag: "AuthenticationError",
      kind: "MissingKey",
    });
    expect(reason.message).toContain("--key radius=<name>");
  });
});

test("only the first part of the name is the provider", async () => {
  radius.nextAnswers.push(eventStream([textEnd, done]));

  await reply({ model: "radius/lab/model-a" });

  expect(radius.requests[0]?.body.model).toBe("lab/model-a");
});

describe("the contract of the models", () => {
  test("holds for Radius", async () => {
    const echo = (id: string, text: string) => ({
      ...echoCall,
      contentIndex: 1,
      toolCall: { ...echoCall.toolCall, id, arguments: { text } },
    });
    const thinking = {
      type: "thinking_end",
      contentIndex: 0,
      content: "Hm",
      contentSignature: "s-thinking",
    };
    radius.nextAnswers.push(
      eventStream([echo("call-1", "segno"), { ...done, reason: "toolUse" }]),
      eventStream([
        thinking,
        echo("call-2", "fold"),
        { ...done, reason: "toolUse" },
      ]),
      eventStream([textEnd, done]),
    );

    const { cost, keptReply } = await Effect.runPromise(
      checkModelsContract(layerWith(settings), "radius/model-a"),
    );

    expect(cost).toBeCloseTo(0.9);
    expect(keptReply).toMatchObject([
      {
        type: "reasoning",
        text: "Hm",
        options: { radius: { thinkingSignature: "s-thinking" } },
      },
      { type: "tool-call", id: "call-2" },
    ]);

    expect(radius.requests).toHaveLength(3);
    const messages: ReadonlyArray<{ role: string }> =
      radius.requests[2]?.body.context.messages;
    expect(messages.map(({ role }) => role)).toEqual([
      "system",
      "user",
      "user",
      "assistant",
      "toolResult",
    ]);
    expect(messages[3]).toMatchObject({
      content: [
        { type: "thinking", thinking: "Hm", thinkingSignature: "s-thinking" },
        { type: "toolCall", id: "call-2" },
      ],
    });
    expect(JSON.stringify(messages)).not.toContain("call-1");
  });

  test("holds for the fake", async () => {
    const echo = (text: string) =>
      fakeReply({ calls: [{ name: "echo", params: { text } }], cost: 0.3 });
    const replies = [
      echo("segno"),
      echo("fold"),
      fakeReply({ text: "fold", cost: 0.3 }),
    ];
    const { layer, requests } = makeFakeModels(() =>
      Effect.succeed(replies.shift() ?? []),
    );

    const { cost } = await Effect.runPromise(
      checkModelsContract(layer, "radius/model-a"),
    );

    expect(cost).toBeCloseTo(0.9);
    expect(requests).toMatchObject([
      { model: "radius/model-a", thinking: "low", tools: ["echo"] },
      { model: "radius/model-a", thinking: "low", tools: ["echo"] },
      { model: "radius/model-a", thinking: "low", tools: ["echo"] },
    ]);
  });
});
