/** server.ts <worker program> */
import { BunRuntime } from "@effect/platform-bun";
import { Layer } from "effect";
import { makeRegistry, registerWorkflow } from "../../registry.ts";
import { serverLayer } from "../../server/server.ts";
import { SurviveStops } from "./workflow.ts";

const worker = process.argv[2];
if (worker === undefined) throw new Error("usage: server.ts <worker program>");

const registry = makeRegistry({
  workflows: [registerWorkflow(SurviveStops, "Survives stops of its VM")],
  rules: {},
});

BunRuntime.runMain(
  Layer.launch(serverLayer(registry, [process.execPath, worker])),
);
