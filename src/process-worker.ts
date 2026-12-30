/** The program of a worker. It works on one run until the run ends or waits, then exits. */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Layer, Schedule, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Models } from "./agent/models.ts";
import { modelsLayer } from "./agent/model-router.ts";
import { ModelPrices } from "./agent/model-prices.ts";
import { RunBudget } from "./agent/run-budget.ts";
import { RunId } from "./api.ts";
import {
  messageStorageLayer,
  selectRunsWithWork,
  processWorkerEngineLayer,
  suspendAtNewStepLayer,
} from "./engine.ts";
import { makePauseGate } from "./pause.ts";
import { ProcessWorker, ProcessWorkerId } from "./process-worker-service.ts";
import { insertEvent, logEventsLayer, RunEvents } from "./run-events.ts";
import { RunVms } from "./vm/run-vms.ts";
import { VmSettings } from "./vm/settings.ts";
import type { DefinedWorkflow, RunOutcome } from "./workflow.ts";

/** Another worker still has the run. */
export const EXIT_LOCKED = 3;

const ProcessWorkerSettings = Config.all({
  runId: Config.schema(RunId, "SEGNO_RUN_ID"),
  databaseUrl: Config.Redacted("SEGNO_DATABASE_URL"),
  vms: VmSettings,
});

const decodeLock = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ locked: Schema.Boolean })]),
);

// The worker is process 1 of its PID namespace. The kernel ignores a SIGKILL that process 1
// sends to itself, so a worker that must stop calls process.exit.
const exit = (code: number) => Effect.sync(() => process.exit(code));

/** Postgres releases the lock when this process ends. If the lock is lost, the process ends. */
const holdLock = Effect.fn("holdLock")(function* (runId: RunId) {
  const sql = yield* SqlClient.SqlClient;
  const connection = yield* sql.reserve;

  const rows = yield* connection.execute(
    "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
    [`segno/run/${runId}`],
    undefined,
  );
  const [{ locked }] = yield* decodeLock(rows);
  if (!locked) return yield* exit(EXIT_LOCKED);

  yield* connection.execute("SELECT 1", [], undefined).pipe(
    Effect.repeat(Schedule.spaced("1 second")),
    Effect.catch((error) =>
      Effect.logError("Lost the lock of the run", error).pipe(
        Effect.andThen(exit(1)),
      ),
    ),
    Effect.forkScoped,
  );
});

const decodePaused = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ isPaused: Schema.Boolean })]),
);

/** Returns when the run is paused and its current work ended. */
const untilPaused = Effect.fn("untilPaused")(function* (
  runId: RunId,
  gate: ReturnType<typeof makePauseGate>,
) {
  const sql = yield* SqlClient.SqlClient;

  for (;;) {
    const rows =
      yield* sql`SELECT is_paused AS "isPaused" FROM runs WHERE id = ${runId}`;
    const [{ isPaused }] = yield* decodePaused(rows);
    yield* gate.setPaused(isPaused);
    if (yield* gate.isIdle) return;

    yield* Effect.sleep("200 millis");
  }
});

const untilNoWork = Effect.fn("untilNoWork")(function* (runId: RunId) {
  const sql = yield* SqlClient.SqlClient;

  for (;;) {
    const work =
      yield* sql`SELECT 1 FROM (${selectRunsWithWork(sql)}) work WHERE entity_id = ${runId} LIMIT 1`;
    if (work.length === 0) return;

    yield* Effect.sleep("20 millis");
  }
});

/** With active child runs, the server sends the cancel after they ended. */
const mustCancel = Effect.fn("mustCancel")(function* (runId: RunId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT 1 FROM runs WHERE id = ${runId} AND cancel_requested
      AND NOT EXISTS (SELECT 1 FROM runs WHERE parent_id = ${runId} AND ended_at IS NULL)
  `;

  return rows.length > 0;
});

const withTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  SqlClient.SqlClient.use((sql) => sql.withTransaction(effect));

const saveOutcome = Effect.fn("saveOutcome")(function* (
  runId: RunId,
  outcome: RunOutcome,
) {
  const sql = yield* SqlClient.SqlClient;
  const result =
    outcome.status === "succeeded" ? JSON.stringify(outcome.result) : null;
  const failure = "failure" in outcome ? outcome.failure : null;
  const endedAt = outcome.status === "suspended" ? sql`NULL` : sql`now()`;

  yield* insertEvent(
    runId,
    outcome.status === "suspended"
      ? { _tag: "Suspended" }
      : { _tag: "Ended", status: outcome.status, failure },
  );
  yield* sql`
    UPDATE runs
    SET status = ${outcome.status}, result = ${result}::text::json, failure = ${failure}, ended_at = ${endedAt}
    WHERE id = ${runId}
  `;
}, withTransaction);

const StoredRun = Schema.Struct({
  workflow: Schema.String,
  input: Schema.Json,
  isCancelSent: Schema.Boolean,
});

export function runProcessWorker(
  definedWorkflow: DefinedWorkflow,
  options: {
    /** The version of Bun that built the program. */
    readonly builtWith?: string;
    readonly storage?: typeof messageStorageLayer;
    readonly models?: Layer.Layer<Models, Config.ConfigError, ModelPrices>;
  } = {},
): void {
  const {
    builtWith = Bun.version,
    storage = messageStorageLayer,
    models = modelsLayer(),
  } = options;
  const gate = makePauseGate();
  const worker = {
    id: ProcessWorkerId.make(crypto.randomUUID()),
    stop: exit(1),
    work: gate.work,
  };

  const work = Effect.fn("work")(function* (runId: RunId, vms: VmSettings) {
    const sql = yield* SqlClient.SqlClient;
    yield* holdLock(runId);
    yield* insertEvent(runId, { _tag: "WorkerStarted" });

    // The server marks the run as suspended. A resume replays it, as after a wait.
    yield* untilPaused(runId, gate).pipe(
      Effect.andThen(exit(0)),
      Effect.catch((error) =>
        Effect.logError("Could not read whether the run is paused", error).pipe(
          Effect.andThen(exit(1)),
        ),
      ),
      Effect.forkScoped,
    );

    if (builtWith !== Bun.version)
      yield* insertEvent(runId, {
        _tag: "LogWritten",
        level: "WARN",
        message: `Built with Bun ${builtWith}, runs with Bun ${Bun.version}`,
        annotations: {},
      });

    const [row] =
      yield* sql`SELECT workflow, input, cancel_sent AS "isCancelSent" FROM runs WHERE id = ${runId}`;
    const run = yield* Schema.decodeUnknownEffect(StoredRun)(row);

    const workflow = definedWorkflow.runnable(run.workflow);
    const engineLayer = processWorkerEngineLayer(runId, storage);

    const outcome = yield* Effect.gen(function* () {
      yield* workflow.start(runId, run.input);
      if (yield* mustCancel(runId)) yield* workflow.cancel(runId);

      yield* untilNoWork(runId);

      return yield* workflow.outcome(runId);
    }).pipe(
      Effect.provide(
        workflow.layer.pipe(
          Layer.provide(logEventsLayer),
          Layer.provideMerge(
            run.isCancelSent
              ? Layer.provideMerge(suspendAtNewStepLayer, engineLayer)
              : engineLayer,
          ),
          Layer.provide(RunVms.layer(runId, vms)),
          Layer.provide(RunBudget.layer(runId)),
          Layer.provide(RunEvents.layer(runId)),
          Layer.provide(models),
          Layer.provide(ModelPrices.layer),
          Layer.provide(Layer.succeed(ProcessWorker, worker)),
          Layer.provide(BunServices.layer),
        ),
      ),
    );

    yield* saveOutcome(runId, outcome);
  }, Effect.scoped);

  ProcessWorkerSettings.pipe(
    Effect.flatMap(({ runId, databaseUrl, vms }) =>
      work(runId, vms).pipe(
        Effect.provide(PgClient.layer({ url: databaseUrl, maxConnections: 4 })),
      ),
    ),
    // Something that a workflow left open must not keep the process alive.
    Effect.andThen(exit(0)),
    BunRuntime.runMain,
  );
}
