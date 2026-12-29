import { Effect, Layer, Option } from "effect";
import { type ModelPrice, ModelPrices } from "../agent/model-prices.ts";
import type { ModelName } from "../api.ts";

export const modelPricesOf = (prices: {
  readonly [Model in ModelName]?: ModelPrice;
}) =>
  Layer.succeed(ModelPrices, {
    find: (model) => Effect.succeed(Option.fromUndefinedOr(prices[model])),
  });
