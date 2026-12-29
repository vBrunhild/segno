/** Downloads the prices of the models each day. */
import { Effect, Layer, Option, Schedule, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { ModelPrice } from "../agent/model-prices.ts";
import type { ModelName } from "../api.ts";

const PRICE_LIST_URL = "https://models.dev/api.json";

const Rates = {
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.Finite,
  cache_write: Schema.Finite,
};

const ListedModel = Schema.Struct({
  cost: Schema.Struct({
    ...Rates,
    tiers: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          ...Rates,
          tier: Schema.Struct({
            type: Schema.Literal("context"),
            size: Schema.Int,
          }),
        }),
      ),
    ),
  }),
  limit: Schema.Struct({ output: Schema.Int }),
});
const decodeModel = Schema.decodeUnknownOption(ListedModel);

const PriceList = Schema.Struct({
  anthropic: Schema.Struct({
    models: Schema.Record(Schema.String, Schema.Json),
  }),
});

const ratesOf = (listed: Schema.Struct.Type<typeof Rates>) => ({
  input: listed.input,
  output: listed.output,
  cacheRead: listed.cache_read,
  cacheWrite: listed.cache_write,
});

const toPrice = ({ cost, limit }: typeof ListedModel.Type): ModelPrice => ({
  ...ratesOf(cost),
  maxOutput: limit.output,
  tiers: (cost.tiers ?? []).map((tier) => ({
    ...ratesOf(tier),
    above: tier.tier.size,
  })),
});

const encodePrice = Schema.encodeEffect(Schema.fromJsonString(ModelPrice));

/** Leaves out the models without a complete price. */
export const downloadPrices = Effect.fn("downloadPrices")(function* (
  url = PRICE_LIST_URL,
) {
  const http = yield* HttpClient.HttpClient;

  const { anthropic } = yield* http
    .get(url)
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(PriceList)),
      Effect.timeout("1 minute"),
    );

  return Object.entries(anthropic.models).flatMap(([name, listed]) =>
    Option.match(decodeModel(listed), {
      onNone: () => [],
      onSome: (model) => [
        {
          model: `anthropic/${name}` satisfies ModelName,
          price: toPrice(model),
        },
      ],
    }),
  );
});

/** A model that is not in the new list keeps its last price. */
export const updatePrices = Effect.fn("updatePrices")(function* (url?: string) {
  const sql = yield* SqlClient.SqlClient;

  for (const { model, price } of yield* downloadPrices(url)) {
    const json = yield* encodePrice(price);
    yield* sql`
      INSERT INTO model_prices (model, price)
      VALUES (${model}, ${json}::text::json)
      ON CONFLICT (model) DO UPDATE SET price = EXCLUDED.price, saved_at = now()
    `;
  }
});

const decodeAge = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ savedAt: Schema.NullOr(Schema.String) })]),
);

const reportFailure = Effect.fn("reportFailure")(function* (error: unknown) {
  const sql = yield* SqlClient.SqlClient;
  const [{ savedAt }] =
    yield* sql`SELECT max(saved_at)::text AS "savedAt" FROM model_prices`.pipe(
      Effect.flatMap((rows) => decodeAge(rows)),
    );

  yield* Effect.logWarning("Cannot download the model prices", error).pipe(
    Effect.annotateLogs({ savedPricesFrom: savedAt ?? "never" }),
  );
});

export const modelPricesLayer = Layer.effectDiscard(
  updatePrices().pipe(
    Effect.tapError((error) => reportFailure(error)),
    Effect.retry(Schedule.spaced("10 minutes")),
    Effect.catchCause((cause) =>
      Effect.logError("Cannot update the model prices", cause),
    ),
    Effect.repeat(Schedule.spaced("1 day")),
    Effect.forkScoped,
  ),
);
