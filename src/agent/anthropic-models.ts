/** Sends the requests of agents to the Messages API of Anthropic. */
import {
  Config,
  Effect,
  Option,
  Predicate,
  Redacted,
  Schema,
  Stream,
} from "effect";
import {
  AiError,
  LanguageModel,
  type Prompt,
  type Response,
  Tool,
} from "effect/ai";
import {
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import { costOf, type ModelPrice, ModelPrices } from "./model-prices.ts";
import {
  hasStaleReasoning,
  missingKey,
  type PromptCache,
  type ProviderModels,
  type ProviderOptions,
  type Thinking,
} from "./models.ts";
import {
  invalidReply,
  readData,
  reasonFromHttpError,
  reasonFromMessage,
  reasonFromResponse,
  turnLabelBlocks,
} from "./provider-http.ts";
import { KEY_SETTING } from "./settings.ts";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";

const Tokens = Schema.optionalKey(Schema.NullOr(Schema.Int));

const MessageStart = Schema.Struct({
  type: Schema.Literal("message_start"),
  message: Schema.Struct({
    usage: Schema.Struct({
      input_tokens: Schema.Int,
      cache_creation_input_tokens: Tokens,
      cache_read_input_tokens: Tokens,
    }),
  }),
});

const BlockStart = Schema.Struct({
  type: Schema.Literal("content_block_start"),
  index: Schema.Int,
  content_block: Schema.Union([
    Schema.Struct({ type: Schema.Literal("text") }),
    Schema.Struct({ type: Schema.Literal("thinking") }),
    Schema.Struct({
      type: Schema.Literal("redacted_thinking"),
      data: Schema.String,
    }),
    Schema.Struct({
      type: Schema.Literal("tool_use"),
      id: Schema.String,
      name: Schema.String,
    }),
  ]),
});

const BlockDelta = Schema.Struct({
  type: Schema.Literal("content_block_delta"),
  index: Schema.Int,
  delta: Schema.Union([
    Schema.Struct({ type: Schema.Literal("text_delta"), text: Schema.String }),
    Schema.Struct({
      type: Schema.Literal("thinking_delta"),
      thinking: Schema.String,
    }),
    Schema.Struct({
      type: Schema.Literal("signature_delta"),
      signature: Schema.String,
    }),
    Schema.Struct({
      type: Schema.Literal("input_json_delta"),
      partial_json: Schema.String,
    }),
  ]),
});

const MessageDelta = Schema.Struct({
  type: Schema.Literal("message_delta"),
  delta: Schema.Struct({
    stop_reason: Schema.Literals([
      "end_turn",
      "stop_sequence",
      "max_tokens",
      "model_context_window_exceeded",
      "tool_use",
      "refusal",
    ]),
    stop_details: Schema.optionalKey(Schema.Json),
  }),
  usage: Schema.Struct({ output_tokens: Schema.Int }),
});

const MessageStop = Schema.Struct({ type: Schema.Literal("message_stop") });

const Failed = Schema.Struct({
  type: Schema.Literal("error"),
  error: Schema.Struct({ type: Schema.String, message: Schema.String }),
});

const USED_EVENTS = new Set([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "message_delta",
  "message_stop",
  "error",
]);

const UnusedEvent = Schema.Struct({
  type: Schema.String.check(
    Schema.makeFilter((type: string) => !USED_EVENTS.has(type)),
  ),
}).pipe(Schema.annotate({ identifier: "UnusedEvent" }));

const decodeEvent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([
      MessageStart,
      BlockStart,
      BlockDelta,
      MessageDelta,
      MessageStop,
      Failed,
      UnusedEvent,
    ]),
  ),
);
type AnthropicEvent = Effect.Success<ReturnType<typeof decodeEvent>>;

const isMessageStart = (
  event: AnthropicEvent,
): event is typeof MessageStart.Type => event.type === "message_start";

const isBlockStart = (event: AnthropicEvent): event is typeof BlockStart.Type =>
  event.type === "content_block_start";

const isBlockDelta = (event: AnthropicEvent): event is typeof BlockDelta.Type =>
  event.type === "content_block_delta";

const isMessageDelta = (
  event: AnthropicEvent,
): event is typeof MessageDelta.Type => event.type === "message_delta";

const isMessageStop = (event: AnthropicEvent) => event.type === "message_stop";

const isFailed = (event: AnthropicEvent): event is typeof Failed.Type =>
  event.type === "error";

const failure = (reason: AiError.AiErrorReason) =>
  AiError.make({ module: "AnthropicModels", method: "generateText", reason });

/** Anthropic needs these fields again when a thinking part goes back in the next request. */
const ReasoningMetadata = Schema.Union([
  Schema.Struct({ signature: Schema.String }),
  Schema.Struct({ redactedData: Schema.String }),
]);
const decodeReasoningMetadata = Schema.decodeUnknownOption(ReasoningMetadata);

/** Text that is not JSON is not a valid input, so the agent gets it back as an error. */
const decodeInput = (json: string): unknown => {
  if (json === "") return {};

  return Option.getOrElse(decodeJson(json), () => `Invalid JSON: ${json}`);
};
const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Json),
);

const toPart = (
  { index, content_block: block }: typeof BlockStart.Type,
  events: ReadonlyArray<AnthropicEvent>,
): ReadonlyArray<Response.PartEncoded> => {
  const deltas = events
    .filter(isBlockDelta)
    .filter((event) => event.index === index)
    .map(({ delta }) => delta);

  switch (block.type) {
    case "text": {
      const text = deltas
        .map((delta) => (delta.type === "text_delta" ? delta.text : ""))
        .join("");

      // Anthropic refuses a request with an empty text.
      return text === "" ? [] : [{ type: "text", text }];
    }
    case "thinking":
      return [
        {
          type: "reasoning",
          text: deltas
            .map((delta) =>
              delta.type === "thinking_delta" ? delta.thinking : "",
            )
            .join(""),
          metadata: {
            anthropic: {
              signature: deltas
                .map((delta) =>
                  delta.type === "signature_delta" ? delta.signature : "",
                )
                .join(""),
            },
          },
        },
      ];
    case "redacted_thinking":
      return [
        {
          type: "reasoning",
          text: "",
          metadata: { anthropic: { redactedData: block.data } },
        },
      ];
    case "tool_use":
      return [
        {
          type: "tool-call",
          id: block.id,
          name: block.name,
          params: decodeInput(
            deltas
              .map((delta) =>
                delta.type === "input_json_delta" ? delta.partial_json : "",
              )
              .join(""),
          ),
        },
      ];
  }
};

const FINISH_REASONS = {
  end_turn: "stop",
  stop_sequence: "stop",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  tool_use: "tool-calls",
} as const;

const toAssistantBlock = (part: Prompt.AssistantMessagePart) => {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "reasoning": {
      const metadata = Option.getOrThrow(
        decodeReasoningMetadata(part.options["anthropic"]),
      );

      return "signature" in metadata
        ? {
            type: "thinking",
            thinking: part.text,
            signature: metadata.signature,
          }
        : { type: "redacted_thinking", data: metadata.redactedData };
    }
    case "tool-call":
      return {
        type: "tool_use",
        id: part.id,
        name: part.name,
        input: Predicate.isObject(part.params) ? part.params : {},
      };
    default:
      throw new Error(`Segno has no messages with a "${part.type}" part`);
  }
};

const toMessages = (message: Prompt.Message): ReadonlyArray<object> => {
  switch (message.role) {
    case "system":
      return [];
    case "user":
      return [
        {
          role: "user",
          content: message.content.map((part) => {
            if (part.type !== "text")
              throw new Error("Segno has no user messages with files");

            return { type: "text", text: part.text };
          }),
        },
      ];
    case "assistant": {
      const isStale = hasStaleReasoning(message);
      const content = message.content
        .filter((part) => !(isStale && part.type === "reasoning"))
        .map((part) => toAssistantBlock(part));

      return content.length === 0 ? [] : [{ role: "assistant", content }];
    }
    case "tool":
      return [
        {
          role: "user",
          content: message.content.map((part) => {
            if (part.type !== "tool-result")
              throw new Error("Segno has no tools that need an approval");

            const text =
              typeof part.result === "string"
                ? part.result
                : (JSON.stringify(part.result) ?? "");

            return {
              type: "tool_result",
              tool_use_id: part.id,
              content: [
                ...(text === "" ? [] : [{ type: "text", text }]),
                ...turnLabelBlocks(message),
              ],
              is_error: part.isFailure,
            };
          }),
        },
      ];
  }
};

const CACHE_CONTROL = {
  short: { type: "ephemeral" },
  long: { type: "ephemeral", ttl: "1h" },
  none: undefined,
} as const satisfies Record<PromptCache, object | undefined>;

const EFFORT = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
} as const satisfies Record<Thinking, string>;

const toRequestBody = (
  { prompt, tools }: LanguageModel.ProviderOptions,
  { model, thinking, promptCache }: ProviderOptions,
  { maxOutput }: ModelPrice,
) => {
  const cacheControl = CACHE_CONTROL[promptCache];

  return {
    model,
    max_tokens: maxOutput,
    stream: true,
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: EFFORT[thinking] },
    // This one moves to the last message of each request.
    cache_control: cacheControl,
    system: prompt.content
      .filter((message) => message.role === "system")
      .map(({ content }) => ({
        type: "text",
        text: content,
        // A fold changes the messages. The tools and the instructions stay in the cache.
        cache_control: cacheControl,
      })),
    tools: tools.map((tool) => ({
      name: tool.name,
      description: Tool.getDescription(tool) ?? "",
      input_schema: Tool.getJsonSchema(tool),
    })),
    messages: prompt.content.flatMap((message) => toMessages(message)),
  };
};

const readEvents = (response: HttpClientResponse.HttpClientResponse) =>
  readData(response).pipe(
    Stream.mapEffect((data) =>
      decodeEvent(data).pipe(Effect.mapError((error) => invalidReply(error))),
    ),
    Stream.takeUntil((event) => isMessageStop(event) || isFailed(event)),
    Stream.mapError((reason) => failure(reason)),
  );

const readReply = Effect.fn("readReply")(function* (options: {
  readonly response: HttpClientResponse.HttpClientResponse;
  readonly price: ModelPrice;
  readonly hasLongCache: boolean;
}) {
  const { response, price, hasLongCache } = options;
  const events = yield* Stream.runCollect(readEvents(response));

  const failed = events.find(isFailed);
  if (failed !== undefined)
    return yield* failure(
      reasonFromMessage(`${failed.error.type}: ${failed.error.message}`),
    );

  const start = events.find(isMessageStart);
  const end = events.findLast(isMessageDelta);
  if (start === undefined || end === undefined || !events.some(isMessageStop))
    return yield* failure(
      new AiError.InternalProviderError({
        description: "The reply ended without its last event",
      }),
    );

  const { stop_reason: stopReason, stop_details: stopDetails } = end.delta;
  if (stopReason === "refusal")
    return yield* failure(
      new AiError.ContentPolicyError({
        description: `Anthropic refused the request: ${JSON.stringify(stopDetails ?? null)}`,
      }),
    );

  const { usage: inputUsage } = start.message;
  const usage = {
    input: inputUsage.input_tokens,
    output: end.usage.output_tokens,
    cacheRead: inputUsage.cache_read_input_tokens ?? 0,
    cacheWrite: inputUsage.cache_creation_input_tokens ?? 0,
  };

  const finish: Response.PartEncoded = {
    type: "finish",
    reason: FINISH_REASONS[stopReason],
    usage: {
      inputTokens: {
        uncached: usage.input,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        total: usage.input + usage.cacheRead + usage.cacheWrite,
      },
      outputTokens: { total: usage.output },
    },
    metadata: { segno: { cost: costOf({ price, usage, hasLongCache }) } },
  };

  return [
    ...events.filter(isBlockStart).flatMap((block) => toPart(block, events)),
    finish,
  ];
});

/** Each call of a model sends one HTTP request. The caller decides about a retry. */
export const makeAnthropicModels = Effect.fn("makeAnthropicModels")(function* (
  url = ANTHROPIC_URL,
) {
  const apiKey = yield* Config.option(Config.Redacted(KEY_SETTING.anthropic));
  const http = yield* HttpClient.HttpClient;
  const prices = yield* ModelPrices;

  const models: ProviderModels = {
    languageModel: Effect.fn("AnthropicModels.languageModel")(
      function* (options) {
        if (Option.isNone(apiKey))
          return yield* failure(missingKey("anthropic"));
        const key = apiKey.value;

        const found = yield* prices.find(`anthropic/${options.model}`);
        if (Option.isNone(found))
          return yield* failure(
            new AiError.InvalidRequestError({
              description: `Segno has no price for anthropic/${options.model}, so it cannot calculate the cost. Check the name of the model. The server downloads the prices each day`,
            }),
          );
        const price = found.value;

        return yield* LanguageModel.make({
          generateText: Effect.fn("AnthropicModels.generateText")(
            function* (request) {
              const response = yield* HttpClientRequest.post(url).pipe(
                HttpClientRequest.setHeaders({
                  "x-api-key": Redacted.value(key),
                  "anthropic-version": API_VERSION,
                }),
                HttpClientRequest.accept("text/event-stream"),
                HttpClientRequest.bodyJsonUnsafe(
                  toRequestBody(request, options, price),
                ),
                (post) => http.execute(post),
                Effect.mapError((error) => failure(reasonFromHttpError(error))),
              );
              if (response.status !== 200)
                return yield* failure(
                  yield* reasonFromResponse("Anthropic", response),
                );

              return yield* readReply({
                response,
                price,
                hasLongCache: options.promptCache === "long",
              });
            },
          ),
          streamText: () => Stream.die("Segno does not stream replies"),
        });
      },
    ),
  };

  return models;
});
