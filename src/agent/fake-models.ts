import { Effect, Layer, Stream } from "effect";
import {
  type AiError,
  LanguageModel,
  type Prompt,
  type Response,
} from "effect/ai";
import { type ConversationOptions, Models } from "./models.ts";

export interface FakeRequest extends ConversationOptions {
  readonly prompt: Prompt.Prompt;
  readonly tools: ReadonlyArray<string>;
}

export const makeFakeModels = (
  reply: (
    request: FakeRequest,
  ) => Effect.Effect<Array<Response.PartEncoded>, AiError.AiError>,
) => {
  const requests: Array<FakeRequest> = [];

  const layer = Layer.succeed(Models, {
    languageModel: Effect.fn("FakeModels.languageModel")(function* (options) {
      return yield* LanguageModel.make({
        generateText: ({ prompt, tools }) => {
          const request = {
            ...options,
            prompt,
            tools: tools.map(({ name }) => name),
          };
          requests.push(request);

          return reply(request);
        },
        streamText: () => Stream.die("Segno does not stream replies"),
      });
    }),
  });

  return { layer, requests };
};

export const fakeReply = (options: {
  readonly text?: string;
  readonly calls?: ReadonlyArray<{
    readonly name: string;
    readonly params: unknown;
  }>;
  readonly finishReason?: Response.FinishReason;
  readonly cost?: number;
  readonly outputTokens?: number;
}): Array<Response.PartEncoded> => {
  const { text, calls = [], cost = 0, outputTokens = 5 } = options;
  const finishReason =
    options.finishReason ?? (calls.length > 0 ? "tool-calls" : "stop");

  return [
    ...(text === undefined ? [] : [{ type: "text" as const, text }]),
    ...calls.map(({ name, params }) => ({
      type: "tool-call" as const,
      id: crypto.randomUUID(),
      name,
      params,
    })),
    {
      type: "finish",
      reason: finishReason,
      usage: {
        inputTokens: { uncached: 10, total: 60, cacheRead: 30, cacheWrite: 20 },
        outputTokens: { total: outputTokens },
      },
      metadata: { segno: { cost } },
    },
  ];
};
