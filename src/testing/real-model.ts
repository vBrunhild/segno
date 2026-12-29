/** Sends three short paid requests to Radius: `bun run src/testing/real-model.ts radius/<model name>` */
import { BunRuntime } from "@effect/platform-bun";
import { Console, Effect, Schema } from "effect";
import { modelsLayer } from "../agent/model-router.ts";
import { ModelName } from "../api.ts";
import { checkModelsContract } from "./models-contract.ts";

const [model] = process.argv.slice(2);
if (model === undefined)
  throw new Error("Usage: bun run src/testing/real-model.ts <model name>");

checkModelsContract(
  modelsLayer(),
  Schema.decodeUnknownSync(ModelName)(model),
).pipe(
  Effect.flatMap(({ cost, keptReply }) =>
    Console.log(
      JSON.stringify({
        cost,
        keptReply: keptReply.map(({ type, options }) => ({
          type,
          metadata: Object.keys(options["radius"] ?? {}),
        })),
      }),
    ),
  ),
  BunRuntime.runMain,
);
