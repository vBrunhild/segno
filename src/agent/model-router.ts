/** Sends the requests of a conversation to the provider in the name of its model. */
import { BunHttpClient } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import type { ModelProvider } from "../api.ts";
import { makeAnthropicModels } from "./anthropic-models.ts";
import { Models, type ProviderModels } from "./models.ts";
import { makeRadiusModels } from "./radius-models.ts";

/** The URLs are for tests. */
export const modelsLayer = (
  urls: { readonly [Provider in ModelProvider]?: string } = {},
) =>
  Layer.effect(
    Models,
    Effect.gen(function* () {
      const providers: Record<ModelProvider, ProviderModels> = {
        anthropic: yield* makeAnthropicModels(urls.anthropic),
        radius: yield* makeRadiusModels(urls.radius),
      };

      return Models.of({
        languageModel: ({ model, ...options }) => {
          // The name of a model can contain more slashes.
          const [provider] = model.split("/", 1) as [ModelProvider];

          return providers[provider].languageModel({
            ...options,
            model: model.slice(provider.length + 1),
          });
        },
      });
    }),
  ).pipe(
    // Bun stops a request after 5 minutes without data, but a model can think longer.
    Layer.provide(BunHttpClient.layerOptions({ timeout: false })),
  );
