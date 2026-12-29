/** The prices of models whose provider reports only tokens. */
import { Context, Effect, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { ModelName } from "../api.ts";
import { ProcessWorker, retryOrStop } from "../process-worker-service.ts";

const Rates = {
  input: Schema.Finite,
  output: Schema.Finite,
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
};

/** In dollars for a million tokens. */
export const ModelPrice = Schema.Struct({
  ...Rates,
  /** The most tokens that a reply can have. */
  maxOutput: Schema.Int,
  /** Other prices for a request with more input tokens than `above`. */
  tiers: Schema.Array(Schema.Struct({ ...Rates, above: Schema.Int })),
});
export type ModelPrice = typeof ModelPrice.Type;

export interface TokenUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/** A cache that lives for an hour costs twice the input price, and the price list does not have it. */
const LONG_CACHE_WRITE = 2;

/** In dollars. */
export const costOf = (options: {
  readonly price: ModelPrice;
  readonly usage: TokenUsage;
  readonly hasLongCache: boolean;
}) => {
  const { price, usage, hasLongCache } = options;
  const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  const rates =
    price.tiers
      .toSorted((a, b) => b.above - a.above)
      .find(({ above }) => inputTokens > above) ?? price;
  const cacheWriteRate = hasLongCache
    ? rates.input * LONG_CACHE_WRITE
    : rates.cacheWrite;

  return (
    (usage.input * rates.input +
      usage.output * rates.output +
      usage.cacheRead * rates.cacheRead +
      usage.cacheWrite * cacheWriteRate) /
    1_000_000
  );
};

const decodeRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ price: ModelPrice })),
);

export class ModelPrices extends Context.Service<
  ModelPrices,
  {
    find(model: ModelName): Effect.Effect<Option.Option<ModelPrice>>;
  }
>()("segno/agent/ModelPrices") {
  /** Reads the prices that the server saved. */
  static readonly layer = Layer.effect(
    ModelPrices,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const worker = yield* ProcessWorker;

      return ModelPrices.of({
        find: Effect.fn("ModelPrices.find")(function* (model) {
          const [row] =
            yield* sql`SELECT price FROM model_prices WHERE model = ${model}`.pipe(
              Effect.flatMap((rows) => decodeRows(rows)),
              retryOrStop,
              Effect.provideService(ProcessWorker, worker),
            );

          return Option.map(Option.fromUndefinedOr(row), ({ price }) => price);
        }),
      });
    }),
  );
}
