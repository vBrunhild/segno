import { BunRuntime } from "@effect/platform-bun";
import { Layer } from "effect";
import { serverLayer } from "../../server/server.ts";

BunRuntime.runMain(Layer.launch(serverLayer));
