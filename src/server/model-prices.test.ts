import { BunHttpClient } from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Effect, Layer, Option, Redacted, type Schema } from "effect";
import type { HttpClient } from "effect/http";
import type { SqlClient } from "effect/sql";
import { ModelPrices } from "../agent/model-prices.ts";
import type { ModelName } from "../api.ts";
import { ProcessWorker, ProcessWorkerId } from "../process-worker-service.ts";
import { startFakeProvider } from "../testing/model-provider.ts";
import { startPostgres } from "../testing/postgres.ts";
import { updatePrices } from "./model-prices.ts";
import { TablesLayer } from "./tables.ts";

const MODEL: ModelName = "anthropic/model-a";

const listOf = (models: Schema.Json) =>
  Response.json({ anthropic: { models } });
const listed = (input: number, more = {}) => ({
  id: "model-a",
  cost: { input, output: 10, cache_read: 0.5, cache_write: 3, ...more },
  limit: { context: 1_000_000, output: 64_000 },
});

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let list: ReturnType<typeof startFakeProvider>;
beforeAll(async () => {
  postgres = await startPostgres();
  list = startFakeProvider();
});
afterAll(async () => {
  await list.close();
  await postgres.stop();
});

const withPrices = async <A, E>(
  body: Effect.Effect<
    A,
    E,
    ModelPrices | HttpClient.HttpClient | SqlClient.SqlClient
  >,
) => {
  const { url } = await postgres.createDatabase();

  return Effect.runPromise(
    body.pipe(
      Effect.provide(
        ModelPrices.layer.pipe(
          Layer.provideMerge(TablesLayer),
          Layer.provideMerge(BunHttpClient.layer),
          Layer.provideMerge(PgClient.layer({ url: Redacted.make(url) })),
          Layer.provide(
            Layer.succeed(ProcessWorker, {
              work: (effect) => effect,
              id: ProcessWorkerId.make("test"),
              stop: Effect.die(new Error("The worker stopped")),
            }),
          ),
        ),
      ),
    ),
  );
};

test("a worker finds the prices of the list, with their tiers", async () => {
  const tier = { input: 4, output: 20, cache_read: 1, cache_write: 6 };
  list.nextAnswers.push(
    listOf({
      "model-a": listed(2, {
        tiers: [{ ...tier, tier: { type: "context", size: 100_000 } }],
      }),
      "without-price": { id: "without-price", limit: { output: 1 } },
    }),
  );

  await withPrices(
    Effect.gen(function* () {
      const prices = yield* ModelPrices;
      expect(yield* prices.find(MODEL)).toEqual(Option.none());

      yield* updatePrices(list.url);

      expect(yield* prices.find(MODEL)).toEqual(
        Option.some({
          input: 2,
          output: 10,
          cacheRead: 0.5,
          cacheWrite: 3,
          maxOutput: 64_000,
          tiers: [
            {
              input: 4,
              output: 20,
              cacheRead: 1,
              cacheWrite: 6,
              above: 100_000,
            },
          ],
        }),
      );
      expect(yield* prices.find("anthropic/without-price")).toEqual(
        Option.none(),
      );
    }),
  );
});

test("a new list replaces the prices, and a failed download keeps them", async () => {
  list.nextAnswers.push(
    listOf({ "model-a": listed(2) }),
    listOf({ "model-a": listed(3) }),
    new Response("No", { status: 500 }),
    Response.json({ another: "list" }),
    listOf({}),
  );

  await withPrices(
    Effect.gen(function* () {
      const prices = yield* ModelPrices;
      const inputPrice = Effect.map(
        prices.find(MODEL),
        (found) => Option.getOrThrow(found).input,
      );

      yield* updatePrices(list.url);
      expect(yield* inputPrice).toBe(2);

      yield* updatePrices(list.url);
      expect(yield* inputPrice).toBe(3);

      yield* Effect.flip(updatePrices(list.url));
      yield* Effect.flip(updatePrices(list.url));
      yield* updatePrices(list.url);
      expect(yield* inputPrice).toBe(3);
    }),
  );
});
