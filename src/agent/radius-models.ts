/** Sends the requests of agents to Radius, in the message format of Pi. */
import { BunHttpClient } from "@effect/platform-bun";
import {
  Clock,
  Effect,
  Layer,
  Option,
  Predicate,
  Redacted,
  Result,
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
import { Sse } from "effect/encoding";
import {
  Headers,
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import {
  type ConversationOptions,
  conversationTooLong,
  Models,
  TurnLabel,
} from "./models.ts";
import { ModelSettings } from "./settings.ts";

const RADIUS_URL = "https://radius.pi.dev/v1/messages";

const TextEnd = Schema.Struct({
  type: Schema.Literal("text_end"),
  contentIndex: Schema.Int,
  content: Schema.String,
  contentSignature: Schema.optionalKey(Schema.String),
});

const ThinkingEnd = Schema.Struct({
  type: Schema.Literal("thinking_end"),
  contentIndex: Schema.Int,
  content: Schema.String,
  contentSignature: Schema.optionalKey(Schema.String),
  redacted: Schema.optionalKey(Schema.Boolean),
});

const ToolCallEnd = Schema.Struct({
  type: Schema.Literal("toolcall_end"),
  contentIndex: Schema.Int,
  toolCall: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    arguments: Schema.Json,
    argumentsError: Schema.optionalKey(Schema.String),
    thoughtSignature: Schema.optionalKey(Schema.String),
    namespace: Schema.optionalKey(Schema.String),
  }),
});

const Done = Schema.Struct({
  type: Schema.Literal("done"),
  reason: Schema.Literals(["stop", "length", "toolUse"]),
  usage: Schema.Struct({
    input: Schema.Int,
    output: Schema.Int,
    cacheRead: Schema.Int,
    cacheWrite: Schema.Int,
    cost: Schema.Struct({ total: Schema.Finite }),
  }),
});

const Failed = Schema.Struct({
  type: Schema.Literal("error"),
  errorMessage: Schema.optionalKey(Schema.String),
});

const USED_EVENTS = new Set([
  "text_end",
  "thinking_end",
  "toolcall_end",
  "done",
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
      TextEnd,
      ThinkingEnd,
      ToolCallEnd,
      Done,
      Failed,
      UnusedEvent,
    ]),
  ),
);
type RadiusEvent = Effect.Success<ReturnType<typeof decodeEvent>>;

type BlockEvent =
  | typeof TextEnd.Type
  | typeof ThinkingEnd.Type
  | typeof ToolCallEnd.Type;

const isBlock = (event: RadiusEvent): event is BlockEvent =>
  "contentIndex" in event;

const isDone = (event: RadiusEvent): event is typeof Done.Type =>
  event.type === "done";

const isFailed = (event: RadiusEvent): event is typeof Failed.Type =>
  event.type === "error";

/** Radius needs these fields again when a part goes back in the next request. */
const PartMetadata = Schema.Struct({
  textSignature: Schema.optionalKey(Schema.String),
  thinkingSignature: Schema.optionalKey(Schema.String),
  redacted: Schema.optionalKey(Schema.Boolean),
  thoughtSignature: Schema.optionalKey(Schema.String),
  namespace: Schema.optionalKey(Schema.String),
});
const decodePartMetadata = Schema.decodeUnknownOption(PartMetadata);

const metadataOf = (part: Prompt.AssistantMessagePart) =>
  Option.getOrUndefined(decodePartMetadata(part.options["radius"]));

const decodeTurnLabel = Schema.decodeUnknownOption(TurnLabel);

const turnLabelBlocks = (message: Prompt.ToolMessage) =>
  Option.match(decodeTurnLabel(message.options["segno"]), {
    onNone: () => [],
    onSome: ({ turn }) => [{ type: "text", text: `[Turn ${turn}]` }],
  });

const failure = (reason: AiError.AiErrorReason) =>
  AiError.make({ module: "RadiusModels", method: "generateText", reason });

const toPart = (event: BlockEvent): Response.PartEncoded => {
  switch (event.type) {
    case "text_end":
      return {
        type: "text",
        text: event.content,
        metadata: {
          radius: {
            ...(event.contentSignature !== undefined && {
              textSignature: event.contentSignature,
            }),
          },
        },
      };
    case "thinking_end":
      return {
        type: "reasoning",
        text: event.content,
        metadata: {
          radius: {
            ...(event.contentSignature !== undefined && {
              thinkingSignature: event.contentSignature,
            }),
            ...(event.redacted !== undefined && { redacted: event.redacted }),
          },
        },
      };
    case "toolcall_end": {
      const { id, name, argumentsError, thoughtSignature, namespace } =
        event.toolCall;

      return {
        type: "tool-call",
        id,
        name,
        // The text is not a valid input, so the agent gets it back as an error.
        params: argumentsError ?? event.toolCall.arguments,
        metadata: {
          radius: {
            ...(thoughtSignature !== undefined && { thoughtSignature }),
            ...(namespace !== undefined && { namespace }),
          },
        },
      };
    }
  }
};

const FINISH_REASONS = {
  stop: "stop",
  length: "length",
  toolUse: "tool-calls",
} as const;

const toFinishPart = ({
  reason,
  usage,
}: typeof Done.Type): Response.PartEncoded => ({
  type: "finish",
  reason: FINISH_REASONS[reason],
  usage: {
    inputTokens: {
      uncached: usage.input,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      total: usage.input + usage.cacheRead + usage.cacheWrite,
    },
    outputTokens: { total: usage.output },
  },
  metadata: { segno: { cost: usage.cost.total } },
});

const NO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const toAssistantBlock = (part: Prompt.AssistantMessagePart) => {
  const metadata = metadataOf(part);

  switch (part.type) {
    case "text":
      return {
        type: "text",
        text: part.text,
        textSignature: metadata?.textSignature,
      };
    case "reasoning":
      return {
        type: "thinking",
        thinking: part.text,
        thinkingSignature: metadata?.thinkingSignature,
        redacted: metadata?.redacted,
      };
    case "tool-call":
      return {
        type: "toolCall",
        id: part.id,
        name: part.name,
        arguments: Predicate.isObject(part.params) ? part.params : {},
        thoughtSignature: metadata?.thoughtSignature,
        namespace: metadata?.namespace,
      };
    default:
      throw new Error(`Segno has no messages with a "${part.type}" part`);
  }
};

const toMessages = (
  message: Prompt.Message,
  model: string,
): ReadonlyArray<object> => {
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
          timestamp: 0,
        },
      ];
    case "assistant": {
      const hasCalls = message.content.some(({ type }) => type === "tool-call");

      return [
        {
          role: "assistant",
          content: message.content.map((part) => toAssistantBlock(part)),
          api: "pi-messages",
          provider: "radius",
          // Radius removes the signatures if the request names another model.
          model,
          usage: NO_USAGE,
          stopReason: hasCalls ? "toolUse" : "stop",
          timestamp: 0,
        },
      ];
    }
    case "tool":
      return message.content.map((part) => {
        if (part.type !== "tool-result")
          throw new Error("Segno has no tools that need an approval");

        const text =
          typeof part.result === "string"
            ? part.result
            : (JSON.stringify(part.result) ?? "");

        return {
          role: "toolResult",
          toolCallId: part.id,
          toolName: part.name,
          content: [{ type: "text", text }, ...turnLabelBlocks(message)],
          isError: part.isFailure,
          timestamp: 0,
        };
      });
  }
};

const toRequestBody = (
  { prompt, tools }: LanguageModel.ProviderOptions,
  { model, thinking, promptCache, sessionId }: ConversationOptions,
) => ({
  model,
  context: {
    messages: [
      {
        role: "system",
        content: prompt.content
          .filter((message) => message.role === "system")
          .map(({ content }) => content)
          .join("\n\n"),
        toolsAdded: tools.map((tool) => ({
          name: tool.name,
          description: Tool.getDescription(tool) ?? "",
          parameters: Tool.getJsonSchema(tool),
        })),
        timestamp: 0,
      },
      ...prompt.content.flatMap((message) => toMessages(message, model)),
    ],
  },
  options: { reasoning: thinking, cacheRetention: promptCache, sessionId },
});

const QUOTA =
  /insufficient_quota|quota|billing|available balance|insufficient balance/i;
const TOO_LONG =
  /prompt (?:is )?too long|input is too long|exceeds max length|request_too_large|context[ _]window|context[ _]length|context size|exceed context limit|range of input length|maximum (?:prompt length|allowed input length)|(?:input|prompt) token count.*exceeds|reduce the length of the messages|model token limit|^413\b/i;
const RATE_LIMIT = /rate.?limit|too many requests/i;
const CONTENT_POLICY =
  /content_filter|content filter|content policy|refused to complete|stopped with: sensitive/i;
const TEMPORARY =
  /overloaded|rate.?limit|too many requests|\b(429|500|502|503|504|529)\b|time.?d? ?out|network|connection|unavailable|server.?error|internal.?error|terminated|upstream|ended without|interrupted/i;

/** A rate limit can also count input tokens, but a retry helps then. */
const isTooLong = (description: string) =>
  TOO_LONG.test(description) && !RATE_LIMIT.test(description);

/** An error inside the stream has no code, only a message. */
const reasonFromMessage = (description: string): AiError.AiErrorReason => {
  if (QUOTA.test(description))
    return new AiError.QuotaExhaustedError({
      metadata: { radius: { description } },
    });
  if (isTooLong(description)) return conversationTooLong(description);
  if (CONTENT_POLICY.test(description))
    return new AiError.ContentPolicyError({ description });
  if (TEMPORARY.test(description))
    return new AiError.InternalProviderError({ description });

  return new AiError.UnknownError({ description });
};

const decodeErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }),
  ),
);

const retryAfterOf = Effect.fn("retryAfterOf")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const header = response.headers["retry-after"];
  if (header === undefined) return undefined;

  const retryAfter = Headers.parseRetryAfter(header);
  if (Result.isFailure(retryAfter)) return undefined;

  return Headers.retryAfterDelay(
    retryAfter.success,
    yield* Clock.currentTimeMillis,
  );
});

const reasonFromResponse = Effect.fn("reasonFromResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const { status } = response;
  const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
  const description = Option.match(decodeErrorBody(body), {
    onNone: () => `Radius answered with status ${status}`,
    onSome: ({ error }) => error.message,
  });

  if (status === 413) return conversationTooLong(description);
  if (status !== 429)
    return isTooLong(description)
      ? conversationTooLong(description)
      : AiError.reasonFromHttpStatus({ status, description });

  if (QUOTA.test(description)) return reasonFromMessage(description);

  return new AiError.RateLimitError({
    retryAfter: yield* retryAfterOf(response),
    metadata: { radius: { description } },
  });
});

const reasonFromHttpError = ({ reason }: HttpClientError.HttpClientError) =>
  "response" in reason
    ? new AiError.InternalProviderError({
        description: `The reply was interrupted: ${reason.message}`,
      })
    : AiError.NetworkError.fromRequestError(reason);

const readEvents = (response: HttpClientResponse.HttpClientResponse) =>
  Stream.suspend(() => {
    let received: Array<string> = [];
    // `Sse.decode` ends the stream at a `retry:` line, so this uses its parser.
    const parser = Sse.makeParser((event) => {
      if (event._tag === "Event") received.push(event.data.trim());
    });

    return response.stream.pipe(
      Stream.mapError((error) => failure(reasonFromHttpError(error))),
      Stream.decodeText(),
      Stream.mapEffect((text) => {
        received = [];
        const error = parser.feed(text);

        return error === undefined
          ? Effect.succeed(received)
          : Effect.fail(
              failure(
                new AiError.InvalidOutputError({ description: error.message }),
              ),
            );
      }),
      Stream.flatMap((events) => Stream.fromIterable(events)),
    );
  }).pipe(
    Stream.filter((data) => data !== "" && data !== "[DONE]"),
    Stream.mapEffect((data) =>
      decodeEvent(data).pipe(
        Effect.mapError((error) =>
          failure(
            new AiError.InvalidOutputError({ description: error.message }),
          ),
        ),
      ),
    ),
    // Radius can keep the connection open after the last event.
    Stream.takeUntil((event) => isDone(event) || isFailed(event)),
  );

const readReply = Effect.fn("readReply")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const events = yield* Stream.runCollect(readEvents(response));

  const failed = events.find(isFailed);
  if (failed !== undefined)
    return yield* failure(
      reasonFromMessage(failed.errorMessage ?? "Radius gave no reason"),
    );

  const done = events.find(isDone);
  if (done === undefined)
    return yield* failure(
      new AiError.InternalProviderError({
        description: "The reply ended without its last event",
      }),
    );

  const blocks = events
    .filter(isBlock)
    .toSorted((a, b) => a.contentIndex - b.contentIndex);

  return [...blocks.map((block) => toPart(block)), toFinishPart(done)];
});

/** Each call of a model sends one HTTP request. The caller decides about a retry. */
export const radiusModelsLayer = ({
  url = RADIUS_URL,
}: { readonly url?: string } = {}) =>
  Layer.effect(
    Models,
    Effect.gen(function* () {
      const { radiusApiKey } = yield* ModelSettings;
      const http = yield* HttpClient.HttpClient;

      return Models.of({
        languageModel: Effect.fn("RadiusModels.languageModel")(
          function* (options) {
            if (Option.isNone(radiusApiKey))
              return yield* failure(
                new AiError.AuthenticationError({
                  kind: "MissingKey",
                  description: "SEGNO_RADIUS_API_KEY is not set",
                }),
              );
            const key = radiusApiKey.value;

            return yield* LanguageModel.make({
              generateText: Effect.fn("RadiusModels.generateText")(
                function* (request) {
                  const response = yield* HttpClientRequest.post(url).pipe(
                    HttpClientRequest.bearerToken(Redacted.value(key)),
                    HttpClientRequest.accept("text/event-stream"),
                    HttpClientRequest.bodyJsonUnsafe(
                      toRequestBody(request, options),
                    ),
                    (post) => http.execute(post),
                    Effect.mapError((error) =>
                      failure(reasonFromHttpError(error)),
                    ),
                  );
                  if (response.status !== 200)
                    return yield* failure(yield* reasonFromResponse(response));

                  return yield* readReply(response);
                },
              ),
              streamText: () => Stream.die("Segno does not stream replies"),
            });
          },
        ),
      });
    }),
  ).pipe(
    // Bun stops a request after 5 minutes without data, but a model can think longer.
    Layer.provide(BunHttpClient.layerOptions({ timeout: false })),
  );
