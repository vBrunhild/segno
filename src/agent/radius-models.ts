/** Sends the requests of agents to Radius, in the message format of Pi. */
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
import {
  missingKey,
  type ProviderModels,
  type ProviderOptions,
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
  { model, thinking, promptCache, sessionId }: ProviderOptions,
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

const readEvents = (response: HttpClientResponse.HttpClientResponse) =>
  readData(response).pipe(
    Stream.filter((data) => data !== "[DONE]"),
    Stream.mapEffect((data) =>
      decodeEvent(data).pipe(Effect.mapError((error) => invalidReply(error))),
    ),
    // Radius can keep the connection open after the last event.
    Stream.takeUntil((event) => isDone(event) || isFailed(event)),
    Stream.mapError((reason) => failure(reason)),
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
export const makeRadiusModels = Effect.fn("makeRadiusModels")(function* (
  url = RADIUS_URL,
) {
  const radiusApiKey = yield* Config.option(
    Config.Redacted(KEY_SETTING.radius),
  );
  const http = yield* HttpClient.HttpClient;

  const models: ProviderModels = {
    languageModel: Effect.fn("RadiusModels.languageModel")(function* (options) {
      if (Option.isNone(radiusApiKey))
        return yield* failure(missingKey("radius"));
      const key = radiusApiKey.value;

      return yield* LanguageModel.make({
        generateText: Effect.fn("RadiusModels.generateText")(
          function* (request) {
            const response = yield* HttpClientRequest.post(url).pipe(
              HttpClientRequest.bearerToken(Redacted.value(key)),
              HttpClientRequest.accept("text/event-stream"),
              HttpClientRequest.bodyJsonUnsafe(toRequestBody(request, options)),
              (post) => http.execute(post),
              Effect.mapError((error) => failure(reasonFromHttpError(error))),
            );
            if (response.status !== 200)
              return yield* failure(
                yield* reasonFromResponse("Radius", response),
              );

            return yield* readReply(response);
          },
        ),
        streamText: () => Stream.die("Segno does not stream replies"),
      });
    }),
  };

  return models;
});
