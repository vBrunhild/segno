/**
 * Sends paid requests to Radius and starts a VM with the running segno-vmd:
 * `bun run src/testing/real-agent/check.ts <model name> <image ID>`
 */
import { BunHttpServer, BunRuntime, BunServices } from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import { Console, Effect, Layer, Redacted, References, Schedule } from "effect";
import { SqlClient } from "effect/sql";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelSettings } from "../../agent/settings.ts";
import { CostLimit, RequestId } from "../../api.ts";
import { makeRegistry, registerWorkflow } from "../../registry.ts";
import { processWorkersLayer } from "../../server/process-workers.ts";
import { apiLayer } from "../../server/server.ts";
import { deleteUnusedDisks } from "../../server/vm-cleanup.ts";
import { ImageId } from "../../vm/vmd.ts";
import { connect } from "../client.ts";
import { startPostgres } from "../postgres.ts";
import { RepairScript } from "./workflow.ts";

const [model, image] = process.argv.slice(2);
if (model === undefined || image === undefined)
  throw new Error("Usage: check.ts <model name> <image ID>");

const TOKEN = "a-token-for-the-tests";
const SOCKET = "/run/segno-vmd/vmd.sock";

const registry = makeRegistry({
  workflows: [registerWorkflow(RepairScript, "Repairs a script")],
  rules: {},
});

const check = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const client = yield* connect(TOKEN);
  const log = join(mkdtempSync(join(tmpdir(), "segno-real-")), "log");

  const { run } = yield* client.runs.submit({
    payload: {
      requestId: RequestId.make(crypto.randomUUID()),
      target: { by: "workflow", name: "RepairScript" },
      input: { log, model },
      again: false,
    },
  });

  const ended = yield* client.runs.get({ params: { id: run.id } }).pipe(
    Effect.repeat({
      until: ({ status }) =>
        ["succeeded", "failed", "cancelled"].includes(status),
      schedule: Schedule.spaced("1 second"),
    }),
    Effect.timeout("10 minutes"),
  );

  const steps = yield* sql`
    SELECT m.payload::json->>'name' AS step, r.payload::json #> '{value,exit,value}' AS reply
    FROM runs_v1_messages m JOIN runs_v1_replies r ON r.request_id = m.request_id
    WHERE m.entity_id = ${run.id} AND m.payload::json->>'name' LIKE 'agent/%'
    ORDER BY r.id
  `;
  yield* Console.log(JSON.stringify(steps, null, 2));
  yield* Console.log(JSON.stringify(ended, null, 2));
  yield* Console.log(readFileSync(log, "utf8"));

  yield* deleteUnusedDisks(SOCKET);
});

const program = Effect.gen(function* () {
  const models = yield* ModelSettings;
  const postgres = yield* Effect.acquireRelease(
    Effect.promise(() => startPostgres()),
    ({ stop }) => Effect.promise(() => stop()),
  );
  const { url } = yield* Effect.promise(() => postgres.createDatabase());
  const databaseUrl = Redacted.make(url);

  const layer = processWorkersLayer({
    command: [process.execPath, join(import.meta.dir, "worker.ts")],
    databaseUrl,
    vms: { socket: SOCKET, images: { test: ImageId.make(image) } },
    models,
  }).pipe(
    Layer.provideMerge(
      apiLayer({
        registry,
        token: Redacted.make(TOKEN),
        defaultCostLimit: CostLimit.make(1),
      }),
    ),
    Layer.provideMerge(BunServices.layer),
    Layer.provideMerge(PgClient.layer({ url: databaseUrl })),
    Layer.provideMerge(BunHttpServer.layerTest),
    Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "Error")),
  );

  yield* Effect.provide(check, layer);
});

BunRuntime.runMain(Effect.scoped(program));
