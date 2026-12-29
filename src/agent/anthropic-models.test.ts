import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { type AiError, Prompt, Tool, Toolkit } from "effect/ai";
import { modelPricesOf } from "../testing/model-prices.ts";
import { eventStream, startFakeProvider } from "../testing/model-provider.ts";
import { checkModelsContract } from "../testing/models-contract.ts";
import type { ModelPrice } from "./model-prices.ts";
import { modelsLayer } from "./model-router.ts";
import {
  type ConversationOptions,
  isConversationTooLong,
  Models,
  withStaleReasoning,
} from "./models.ts";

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

type JsonFields = { readonly [name: string]: Schema.Json };

const start = {
  type: "message_start",
  message: {
    usage: {
      input_tokens: 1_000,
      cache_read_input_tokens: 2_000,
      cache_creation_input_tokens: 3_000,
      output_tokens: 1,
    },
  },
};
const block = (
  index: number,
  content_block: JsonFields,
  ...deltas: ReadonlyArray<JsonFields>
): ReadonlyArray<JsonFields> => [
  { type: "content_block_start", index, content_block },
  ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })),
  { type: "content_block_stop", index },
];
const text = (index: number, ...parts: ReadonlyArray<string>) =>
  block(
    index,
    { type: "text", text: "" },
    ...parts.map((part) => ({ type: "text_delta", text: part })),
  );
const thinking = (index: number, thought: string, signature: string) =>
  block(
    index,
    { type: "thinking", thinking: "", signature: "" },
    ...(thought === "" ? [] : [{ type: "thinking_delta", thinking: thought }]),
    { type: "signature_delta", signature },
  );
const call = (
  index: number,
  { id = "1", name = "echo", input = ['{"te', 'xt":"a"}'] } = {},
) =>
  block(
    index,
    { type: "tool_use", id, name, input: {} },
    ...input.map((partial_json) => ({
      type: "input_json_delta",
      partial_json,
    })),
  );
const end = (
  stop_reason: string,
  more: JsonFields = {},
): ReadonlyArray<JsonFields> => [
  {
    type: "message_delta",
    delta: { stop_reason, stop_sequence: null, ...more },
    usage: { output_tokens: 4_000 },
  },
  { type: "message_stop" },
];
const hi = () => eventStream([start, ...text(0, "Hi"), ...end("end_turn")]);

const price: ModelPrice = {
  input: 2,
  output: 10,
  cacheRead: 0.5,
  cacheWrite: 3,
  maxOutput: 64_000,
  tiers: [],
};
const tier = { input: 20, output: 100, cacheRead: 5, cacheWrite: 30 };

const prices = modelPricesOf({
  "anthropic/model-a": price,
  "anthropic/below-tier": { ...price, tiers: [{ ...tier, above: 6_000 }] },
  "anthropic/above-tier": {
    ...price,
    tiers: [
      { ...tier, above: 5_999 },
      { ...tier, input: 0, above: 1_000 },
    ],
  },
});

let anthropic: ReturnType<typeof startFakeProvider>;
beforeEach(() => {
  anthropic = startFakeProvider();
});
afterEach(() => anthropic.close());

const settings = { SEGNO_ANTHROPIC_API_KEY: "secret-key" };

const layerWith = (env: Record<string, string>) =>
  modelsLayer({ anthropic: anthropic.url }).pipe(
    Layer.provide(prices),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
  );

interface AskOptions extends Partial<ConversationOptions> {
  readonly prompt?: Prompt.Prompt;
  readonly env?: Record<string, string>;
}

const ask = ({
  prompt = question,
  env = settings,
  ...options
}: AskOptions = {}) =>
  Effect.gen(function* () {
    const models = yield* Models;
    const languageModel = yield* models.languageModel({
      model: "anthropic/model-a",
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
  }).pipe(Effect.provide(layerWith(env)));

const reply = (options?: AskOptions) => Effect.runPromise(ask(options));

const failureOf = (options?: AskOptions) =>
  Effect.runPromise(
    ask(options).pipe(
      Effect.flip,
      Effect.filterOrElse(
        (error): error is AiError.AiError => error._tag === "AiError",
        (error) => Effect.die(error),
      ),
    ),
  );

const finishOf = async (options?: AskOptions) =>
  (await reply(options)).content.find((part) => part.type === "finish");

const bodyFor = async (options?: AskOptions) => {
  anthropic.nextAnswers.push(hi());
  await reply(options);

  return anthropic.requests.at(-1)?.body;
};

describe("a request to Anthropic", () => {
  test("has the key, the version, the model, the instructions and the tools", async () => {
    const body = await bodyFor();

    const headers = anthropic.requests[0]?.headers;
    expect(headers?.get("x-api-key")).toBe("secret-key");
    expect(headers?.get("anthropic-version")).toBe("2026-10-21");
    expect(body).toEqual({
      model: "model-a",
      max_tokens: 64_000,
      stream: true,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "medium" },
      cache_control: { type: "ephemeral" },
      system: [
        {
          type: "text",
          text: "Be short.",
          cache_control: { type: "ephemeral" },
        },
      ],
      tools: [
        {
          name: "echo",
          description: "Returns the text",
          input_schema: expect.objectContaining({
            type: "object",
            required: ["text"],
          }),
        },
      ],
      messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    });
  });

  test("can keep the cache for an hour or not at all", async () => {
    const hour = { type: "ephemeral", ttl: "1h" };
    const long = await bodyFor({ promptCache: "long" });
    expect(long.cache_control).toEqual(hour);
    expect(long.system[0].cache_control).toEqual(hour);

    const none = await bodyFor({ promptCache: "none" });
    expect(JSON.stringify(none)).not.toContain("cache_control");
  });

  test("sends the lowest effort for minimal thinking", async () => {
    const body = await bodyFor({ thinking: "minimal" });

    expect(body.output_config).toEqual({ effort: "low" });
  });

  const conversation = async () => {
    anthropic.nextAnswers.push(
      eventStream([
        start,
        { type: "ping" },
        ...thinking(0, "Hm", "s-1"),
        ...thinking(1, "", "s-2"),
        ...block(2, { type: "redacted_thinking", data: "hidden" }),
        ...text(3, "I ", "call"),
        ...text(4),
        ...call(5),
        ...call(6, { id: "2", input: ["{broken"] }),
        ...end("tool_use"),
      ]),
    );
    const { content } = await reply();
    const results = Prompt.toolMessage({
      content: ["1", "2"].map((id) =>
        Prompt.toolResultPart({
          id,
          name: "echo",
          isFailure: id === "2",
          result: id === "1" ? "" : "broken",
          providerExecuted: false,
        }),
      ),
      options: { segno: { turn: 7 } },
    });

    return { replies: Prompt.fromResponseParts(content).content, results };
  };

  const calls = [
    { type: "tool_use", id: "1", name: "echo", input: { text: "a" } },
    { type: "tool_use", id: "2", name: "echo", input: {} },
  ];

  test("returns the parts of an earlier reply unchanged", async () => {
    const { replies, results } = await conversation();

    const { messages } = await bodyFor({
      prompt: throughJson(
        Prompt.fromMessages([...question.content, ...replies, results]),
      ),
    });

    const label = { type: "text", text: "[Turn 7]" };
    expect(messages.slice(1)).toEqual([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Hm", signature: "s-1" },
          { type: "thinking", thinking: "", signature: "s-2" },
          { type: "redacted_thinking", data: "hidden" },
          { type: "text", text: "I call" },
          ...calls,
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "1",
            content: [label],
            is_error: false,
          },
          {
            type: "tool_result",
            tool_use_id: "2",
            content: [{ type: "text", text: "broken" }, label],
            is_error: true,
          },
        ],
      },
    ]);
  });

  test("leaves out the reasoning from before a fold", async () => {
    const { replies, results } = await conversation();

    const { messages } = await bodyFor({
      prompt: throughJson(
        Prompt.fromMessages([
          ...question.content,
          ...replies.map((message) => withStaleReasoning(message)),
          results,
        ]),
      ),
    });

    expect(messages[1]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "I call" }, ...calls],
    });
  });
});

describe("a reply from Anthropic", () => {
  test.each([
    ["end_turn", "stop"],
    ["stop_sequence", "stop"],
    ["max_tokens", "length"],
    ["model_context_window_exceeded", "length"],
    ["tool_use", "tool-calls"],
  ])("with the reason %s has its usage", async (reason, expected) => {
    anthropic.nextAnswers.push(
      eventStream([start, ...text(0, "Hi"), ...end(reason)]),
    );

    expect(await finishOf()).toMatchObject({
      reason: expected,
      usage: {
        inputTokens: {
          uncached: 1_000,
          cacheRead: 2_000,
          cacheWrite: 3_000,
          total: 6_000,
        },
        outputTokens: { total: 4_000 },
      },
    });
  });

  test.each([
    ["normal prices", { model: "anthropic/model-a" }, 0.052],
    ["a long cache", { promptCache: "long" }, 0.055],
    ["a tier that it does not reach", { model: "anthropic/below-tier" }, 0.052],
    [
      "the highest tier that it reaches",
      { model: "anthropic/above-tier" },
      0.52,
    ],
  ] as const)("has its cost with %s", async (_, options, cost) => {
    anthropic.nextAnswers.push(hi());

    const finish = await finishOf(options);

    expect(finish?.metadata["segno"]).toEqual({
      cost: expect.closeTo(cost, 10),
    });
  });

  test.each([
    ["an undeclared tool", { name: "unknown" }, { text: "a" }],
    ["invalid input", { input: ['{"text":1}'] }, { text: 1 }],
    ["no input", { input: [] }, {}],
    ["input that is not JSON", { input: ["{"] }, "Invalid JSON: {"],
  ])("can call a tool with %s", async (_, change, params) => {
    anthropic.nextAnswers.push(
      eventStream([start, ...call(0, change), ...end("tool_use")]),
    );

    const { content } = await reply();

    const found: unknown = content.find((part) => part.type === "tool-call");
    expect(found).toMatchObject({ id: "1", params });
  });
});

describe("a failed request to Anthropic", () => {
  test.each([
    ["overloaded_error", "Overloaded", "InternalProviderError", true],
    ["api_error", "Internal server error", "InternalProviderError", true],
  ])("with the event %s gives %s", async (type, message, tag, isRetryable) => {
    anthropic.nextAnswers.push(
      eventStream([
        start,
        ...text(0, "Hi"),
        { type: "error", error: { type, message } },
      ]),
    );

    const error = await failureOf();

    expect(error.reason._tag).toBe(tag as typeof error.reason._tag);
    expect(error.isRetryable).toBe(isRetryable);
  });

  test("can be repeated if the stream ends early", async () => {
    anthropic.nextAnswers.push(eventStream([start, ...text(0, "Hi")]));

    expect((await failureOf()).isRetryable).toBe(true);
  });

  test("tells why Anthropic refused it", async () => {
    anthropic.nextAnswers.push(
      eventStream([
        start,
        ...end("refusal", { stop_details: { category: "cyber" } }),
      ]),
    );

    const { reason, isRetryable } = await failureOf();

    expect(reason._tag).toBe("ContentPolicyError");
    expect(reason.message).toContain("cyber");
    expect(isRetryable).toBe(false);
  });

  test.each([
    [
      400,
      "Your credit balance is too low to access the Anthropic API",
      "QuotaExhaustedError",
      false,
    ],
    [401, "invalid x-api-key", "AuthenticationError", false],
    [429, "Too many requests", "RateLimitError", true],
    [529, "Overloaded", "InternalProviderError", true],
  ])(
    'with the status %i and "%s" gives %s',
    async (status, message, tag, isRetryable) => {
      anthropic.nextAnswers.push(
        Response.json(
          { type: "error", error: { type: "an_error", message } },
          { status },
        ),
      );

      const error = await failureOf();

      expect(error.reason._tag).toBe(tag as typeof error.reason._tag);
      expect(error.isRetryable).toBe(isRetryable);
    },
  );

  test("can be too long", async () => {
    anthropic.nextAnswers.push(
      Response.json(
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "prompt is too long: 1000001 tokens > 1000000 maximum",
          },
        },
        { status: 400 },
      ),
    );

    expect(isConversationTooLong((await failureOf()).reason)).toBe(true);
  });

  test("is not sent without a price or without a key", async () => {
    const unknown = await failureOf({ model: "anthropic/model-x" });
    expect(unknown.reason._tag).toBe("InvalidRequestError");
    expect(unknown.message).toContain("no price for anthropic/model-x");

    const { reason } = await failureOf({ env: {} });
    expect(reason).toMatchObject({
      _tag: "AuthenticationError",
      kind: "MissingKey",
    });

    expect(anthropic.requests).toEqual([]);
  });
});

test("the contract of the models holds for Anthropic", async () => {
  const echo = (id: string, value: string) =>
    eventStream([
      start,
      ...thinking(0, "Hm", `s-${id}`),
      ...call(1, { id, input: [JSON.stringify({ text: value })] }),
      ...end("tool_use"),
    ]);
  anthropic.nextAnswers.push(echo("1", "segno"), echo("2", "fold"), hi());

  const { cost } = await Effect.runPromise(
    checkModelsContract(layerWith(settings), "anthropic/model-a"),
  );

  expect(cost).toBeCloseTo(0.156, 10);
  const [, second, third] = anthropic.requests;
  expect(JSON.stringify(second?.body)).toContain("s-1");
  expect(JSON.stringify(third?.body)).not.toContain("s-2");
});
