/** What the providers have in common: event streams, errors and turn labels. */
import { Clock, Effect, Option, Result, Schema, Stream } from "effect";
import { AiError, type Prompt } from "effect/ai";
import { Sse } from "effect/encoding";
import {
  Headers,
  type HttpClientError,
  type HttpClientResponse,
} from "effect/http";
import { conversationTooLong, TurnLabel } from "./models.ts";

const decodeTurnLabel = Schema.decodeUnknownOption(TurnLabel);

export const turnLabelBlocks = (message: Prompt.ToolMessage) =>
  Option.match(decodeTurnLabel(message.options["segno"]), {
    onNone: () => [],
    onSome: ({ turn }) => [{ type: "text", text: `[Turn ${turn}]` }],
  });

const QUOTA =
  /insufficient_quota|quota|billing|credit balance|available balance|insufficient balance/i;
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
export const reasonFromMessage = (
  description: string,
): AiError.AiErrorReason => {
  if (QUOTA.test(description))
    return new AiError.QuotaExhaustedError({
      metadata: { segno: { description } },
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

export const reasonFromResponse = Effect.fn("reasonFromResponse")(function* (
  provider: string,
  response: HttpClientResponse.HttpClientResponse,
) {
  const { status } = response;
  const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
  const description = Option.match(decodeErrorBody(body), {
    onNone: () => `${provider} answered with status ${status}`,
    onSome: ({ error }) => error.message,
  });

  if (status === 413) return conversationTooLong(description);
  // Anthropic reports an empty balance with the status 400.
  if (status < 500 && QUOTA.test(description))
    return reasonFromMessage(description);
  if (status !== 429)
    return isTooLong(description)
      ? conversationTooLong(description)
      : AiError.reasonFromHttpStatus({ status, description });

  return new AiError.RateLimitError({
    retryAfter: yield* retryAfterOf(response),
    metadata: { segno: { description } },
  });
});

export const reasonFromHttpError = ({
  reason,
}: HttpClientError.HttpClientError) =>
  "response" in reason
    ? new AiError.InternalProviderError({
        description: `The reply was interrupted: ${reason.message}`,
      })
    : AiError.NetworkError.fromRequestError(reason);

export const invalidReply = ({ message }: { readonly message: string }) =>
  new AiError.InvalidOutputError({ description: message });

/** The data of each event in the reply. */
export const readData = (response: HttpClientResponse.HttpClientResponse) =>
  Stream.suspend(() => {
    let received: Array<string> = [];
    // `Sse.decode` ends the stream at a `retry:` line, so this uses its parser.
    const parser = Sse.makeParser((event) => {
      if (event._tag === "Event") received.push(event.data.trim());
    });

    return response.stream.pipe(
      Stream.mapError((error) => reasonFromHttpError(error)),
      Stream.decodeText(),
      Stream.mapEffect((text) => {
        received = [];
        const error = parser.feed(text);

        return error === undefined
          ? Effect.succeed(received)
          : Effect.fail(invalidReply(error));
      }),
      Stream.flatMap((events) => Stream.fromIterable(events)),
      Stream.filter((data) => data !== ""),
    );
  });
