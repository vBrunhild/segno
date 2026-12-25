import { Effect, Layer, Stream } from "effect";
import {
  type AiError,
  LanguageModel,
  type Prompt,
  type Response,
} from "effect/ai";
import { type ConversationOptions, Models } from "./models.ts";

export interface FakeRequest extends ConversationOptions {
  readonly agent: string;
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
    ofAgent: Effect.fn("FakeModels.ofAgent")(function* (agent, options) {
      const languageModel = yield* LanguageModel.make({
        generateText: ({ prompt, tools }) => {
          const request = {
            ...options,
            agent,
            prompt,
            tools: tools.map(({ name }) => name),
          };
          requests.push(request);

          return reply(request);
        },
        streamText: () => Stream.die("Segno does not stream replies"),
      });

      return { model: `fake/${agent}`, languageModel };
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
}): Array<Response.PartEncoded> => {
  const { text, calls = [], cost = 0 } = options;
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
        inputTokens: { uncached: 10, total: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5 },
      },
      metadata: { segno: { cost } },
    },
  ];
};
