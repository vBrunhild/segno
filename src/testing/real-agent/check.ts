/**
 * Sends paid requests to the provider and starts a VM with the running segno-vmd.
 * The workflow uses the image with the name "test":
 * `bun run src/testing/real-agent/check.ts <provider>/<model name>`
 */
import {
  BunHttpClient,
  BunHttpServer,
  BunRuntime,
  BunServices,
} from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import {
  ConfigProvider,
  Console,
  Effect,
  Layer,
  Redacted,
  References,
  Schedule,
} from "effect";
import { SqlClient } from "effect/sql";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CostLimit, RequestId } from "../../api.ts";
import { readApiKeys } from "../../server/api-keys.ts";
import { updatePrices } from "../../server/model-prices.ts";
import { processWorkersLayer } from "../../server/process-workers.ts";
import { apiLayer } from "../../server/server.ts";
import { deleteUnusedDisks } from "../../server/vm-cleanup.ts";
import { connect } from "../../client.ts";
import { startPostgres } from "../postgres.ts";

const [model] = process.argv.slice(2);
if (model === undefined) throw new Error("Usage: check.ts <model name>");

const TOKEN = "a-token-for-the-tests";
const SOCKET = "/run/segno-vmd/vmd.sock";

const check = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* updatePrices().pipe(Effect.provide(BunHttpClient.layer));
  const client = yield* connect(TOKEN);
  const log = join(mkdtempSync(join(tmpdir(), "segno-real-")), "log");

  const worker = join(import.meta.dir, "worker.ts");
  const { name } = yield* client.workflows.deploy({
    payload: { code: `import ${JSON.stringify(worker)};` },
  });

  const { run } = yield* client.runs.submit({
    payload: {
      requestId: RequestId.make(crypto.randomUUID()),
      workflow: name,
      source: "test",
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
  const apiKeys = readApiKeys(yield* ConfigProvider.ConfigProvider);
  const postgres = yield* Effect.acquireRelease(
    Effect.promise(() => startPostgres()),
    ({ stop }) => Effect.promise(() => stop()),
  );
  const { url } = yield* Effect.promise(() => postgres.createDatabase());
  const databaseUrl = Redacted.make(url);

  const layer = processWorkersLayer({
    maxActiveRuns: 1,
    databaseUrl,
    vms: { socket: SOCKET },
    readApiKeys: apiKeys,
  }).pipe(
    Layer.provideMerge(
      apiLayer({
        token: Redacted.make(TOKEN),
        defaultCostLimit: CostLimit.make(1),
        readApiKeys: apiKeys,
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
