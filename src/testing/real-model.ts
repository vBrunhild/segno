/** Sends two short paid requests to Radius: `bun run src/testing/real-model.ts <model name>` */
import { BunRuntime } from "@effect/platform-bun";
import { Console, Effect } from "effect";
import { radiusModelsLayer } from "../agent/radius-models.ts";
import { checkModelsContract } from "./models-contract.ts";

const [model] = process.argv.slice(2);
if (model === undefined)
  throw new Error("Usage: bun run src/testing/real-model.ts <model name>");

checkModelsContract(radiusModelsLayer(), model).pipe(
  Effect.flatMap((cost) => Console.log(`Success. Cost: $${cost}`)),
  BunRuntime.runMain,
);
