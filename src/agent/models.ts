import { Context, type Effect, Equal, Schema } from "effect";
import { AiError, type LanguageModel } from "effect/ai";

export const Thinking = Schema.Literals([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type Thinking = typeof Thinking.Type;

export const PromptCache = Schema.Literals(["short", "long", "none"]);
export type PromptCache = typeof PromptCache.Type;

export interface ConversationOptions {
  readonly model: string;
  readonly thinking: Thinking;
  readonly promptCache: PromptCache;
  readonly sessionId: string;
}

/**
 * A tool message can have the number of its turn in `options.segno`. Each implementation shows it
 * to the model with each result of the message.
 */
export const TurnLabel = Schema.Struct({ turn: Schema.Int });

const TOO_LONG = { conversationTooLong: true };

export const conversationTooLong = (description: string) =>
  new AiError.InvalidRequestError({
    description,
    metadata: { segno: TOO_LONG },
  });

export const isConversationTooLong = (reason: AiError.AiErrorReason) =>
  reason._tag === "InvalidRequestError" &&
  Equal.equals(reason.metadata["segno"], TOO_LONG);

/** An implementation fails with `conversationTooLong` if the messages do not fit into the model. */
export class Models extends Context.Service<
  Models,
  {
    /** The finish part of each reply has its cost in dollars in `metadata.segno.cost`. */
    languageModel(
      options: ConversationOptions,
    ): Effect.Effect<LanguageModel.LanguageModel, AiError.AiError>;
  }
>()("segno/agent/Models") {}
