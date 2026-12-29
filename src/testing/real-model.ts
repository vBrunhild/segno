/** Sends three short paid requests: `bun run src/testing/real-model.ts <provider>/<model name>` */
import { BunHttpClient, BunRuntime } from "@effect/platform-bun";
import { Console, Effect, Layer, Schema } from "effect";
import { modelsLayer } from "../agent/model-router.ts";
import { ModelName } from "../api.ts";
import { downloadPrices } from "../server/model-prices.ts";
import { modelPricesOf } from "./model-prices.ts";
import { checkModelsContract } from "./models-contract.ts";

const [model] = process.argv.slice(2);
if (model === undefined)
  throw new Error("Usage: bun run src/testing/real-model.ts <model name>");

const pricesLayer = Layer.unwrap(
  Effect.map(downloadPrices(), (prices) =>
    modelPricesOf(
      Object.fromEntries(prices.map(({ model, price }) => [model, price])),
    ),
  ),
).pipe(Layer.provide(BunHttpClient.layer));

checkModelsContract(
  modelsLayer().pipe(Layer.provide(pricesLayer)),
  Schema.decodeUnknownSync(ModelName)(model),
).pipe(
  Effect.flatMap(({ cost, keptReply }) =>
    Console.log(
      JSON.stringify({
        cost,
        keptReply: keptReply.map(({ type, options }) => ({
          type,
          metadata: Object.values(options).flatMap((own) =>
            Object.keys(own ?? {}),
          ),
        })),
      }),
    ),
  ),
  BunRuntime.runMain,
);
