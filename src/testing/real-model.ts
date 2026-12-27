/** Sends three short paid requests to Radius: `bun run src/testing/real-model.ts <model name>` */
import { BunRuntime } from "@effect/platform-bun";
import { Console, Effect } from "effect";
import { radiusModelsLayer } from "../agent/radius-models.ts";
import { checkModelsContract } from "./models-contract.ts";

const [model] = process.argv.slice(2);
if (model === undefined)
  throw new Error("Usage: bun run src/testing/real-model.ts <model name>");

checkModelsContract(radiusModelsLayer(), model).pipe(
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
