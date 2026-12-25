import { Context, type Effect, Schema } from "effect";
import type { AiError, LanguageModel } from "effect/ai";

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

export class Models extends Context.Service<
  Models,
  {
    /** The finish part of each reply has its cost in dollars in `metadata.segno.cost`. */
    languageModel(
      options: ConversationOptions,
    ): Effect.Effect<LanguageModel.LanguageModel, AiError.AiError>;
  }
>()("segno/agent/Models") {}
