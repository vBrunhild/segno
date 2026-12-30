/** Starts a worker for each run that can continue. */
import {
  Config,
  Effect,
  FiberMap,
  Layer,
  Option,
  Redacted,
  Schedule,
  Schema,
} from "effect";
import { ChildProcess } from "effect/process";
import { SqlClient } from "effect/sql";
import { ApiKeyChoice, RunId } from "../api.ts";
import { bundleCommand } from "../bundle-process.ts";
import { selectRunsWithWork, selectSavedSteps } from "../engine.ts";
import { EXIT_LOCKED } from "../process-worker.ts";
import { insertEvent } from "../run-events.ts";
import { vmEnvironment, type VmSettings } from "../vm/settings.ts";
import { apiKeySettings, type ReadApiKeys } from "./api-keys.ts";
import { Bundles } from "./bundles.ts";

const MAX_CRASHES = 5;

const decodeIds = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: RunId })),
);

const decodeStarted = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ apiKeys: ApiKeyChoice })),
);

const decodeCrashes = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ crashes: Schema.Int })),
);

export const processWorkersLayer = (options: {
  readonly databaseUrl: Redacted.Redacted;
  readonly maxActiveRuns: number;
  readonly vms: VmSettings;
  readonly readApiKeys: ReadApiKeys;
}) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const bundles = yield* Bundles;
      const workers = yield* FiberMap.make<RunId>();
      const { PATH, HOME } = yield* Config.all({
        PATH: Config.String("PATH"),
        HOME: Config.String("HOME"),
      });

      /** The exit code, or undefined if a signal stopped the worker. */
      const runProcess = Effect.fn("ProcessWorkers.runProcess")(function* (
        runId: RunId,
        code: Uint8Array,
        apiKeys: ApiKeyChoice,
      ) {
        const saved = yield* options.readApiKeys;
        const [program, ...args] = yield* bundleCommand(code, "run");
        const worker = yield* ChildProcess.make(program, args, {
          // Bun loads the file `.env` of its working directory.
          cwd: "/",
          // The worker does not get the token of the server.
          env: {
            PATH,
            HOME,
            SEGNO_RUN_ID: runId,
            SEGNO_DATABASE_URL: options.databaseUrl,
            ...vmEnvironment(options.vms),
            ...apiKeySettings(saved, apiKeys),
          },
          stdin: "ignore",
          stdout: "inherit",
          stderr: "inherit",
          // unshare blocks SIGTERM while it waits.
          killSignal: "SIGKILL",
        });

        return yield* worker.exitCode.pipe(
          Effect.map((code) => Number(code)),
          Effect.orElseSucceed(() => undefined),
        );
      }, Effect.scoped);

      const failRun = Effect.fn("ProcessWorkers.failRun")(function* (
        runId: RunId,
        failure: string,
      ) {
        const failed = yield* sql`
          UPDATE runs SET status = 'failed', failure = ${failure}, ended_at = now()
          WHERE id = ${runId} AND ended_at IS NULL
          RETURNING id
        `;
        if (failed.length === 0) return;

        yield* insertEvent(runId, { _tag: "Ended", status: "failed", failure });
      }, sql.withTransaction);

      /** Returns the number of crashes since the last saved step, or nothing for an ended run. */
      const saveCrash = Effect.fn("ProcessWorkers.saveCrash")(function* (
        runId: RunId,
        exitCode: number | undefined,
      ) {
        const savedSteps = sql`(${selectSavedSteps(sql, runId)})`;

        // A saved step is progress, so the count starts again.
        const [counted] = yield* sql`
          UPDATE runs
          SET crashes = CASE WHEN ${savedSteps} > saved_steps THEN 1 ELSE crashes + 1 END,
              saved_steps = ${savedSteps}
          WHERE id = ${runId} AND ended_at IS NULL
          RETURNING crashes
        `.pipe(Effect.flatMap((rows) => decodeCrashes(rows)));
        if (counted === undefined) return undefined;

        const { crashes } = counted;

        yield* insertEvent(runId, {
          _tag: "WorkerCrashed",
          crashes,
          exitCode: exitCode ?? null,
        });
        if (crashes < MAX_CRASHES) return crashes;

        yield* failRun(
          runId,
          `The worker crashed ${crashes} times without saving a step`,
        );

        return crashes;
      }, sql.withTransaction);

      const recordCrash = Effect.fn("ProcessWorkers.recordCrash")(function* (
        runId: RunId,
        exitCode: number | undefined,
      ) {
        const crashes = yield* saveCrash(runId, exitCode);
        if (crashes === undefined) return;

        yield* Effect.logWarning("Worker crashed").pipe(
          Effect.annotateLogs({
            runId,
            crashes,
            exitCode: exitCode ?? "none, stopped by a signal",
          }),
        );

        yield* Effect.sleep(`${crashes * 200} millis`);
      });

      const supervise = Effect.fn("ProcessWorkers.supervise")(function* (
        runId: RunId,
      ) {
        const [started] = yield* sql`
          UPDATE runs SET status = 'running'
          WHERE id = ${runId} AND status IN ('queued', 'running', 'suspended') AND NOT is_paused
          RETURNING api_keys AS "apiKeys"
        `.pipe(Effect.flatMap((rows) => decodeStarted(rows)));
        if (started === undefined) return;

        const code = yield* bundles.codeOfRun(runId);
        if (Option.isNone(code))
          return yield* failRun(
            runId,
            "The saved code of this run is missing or damaged",
          );

        const exitCode = yield* runProcess(runId, code.value, started.apiKeys);
        if (exitCode === 0) return;

        // A worker of a previous server can still have the run. Wait for it.
        if (exitCode === EXIT_LOCKED) return yield* Effect.sleep("1 second");

        yield* recordCrash(runId, exitCode);
      });

      /** The next worker of the run applies the cancel, which is already sent. */
      const killStoppedWorkers = Effect.gen(function* () {
        const rows = yield* sql`
          UPDATE runs SET stop_sent = true
          WHERE stop_requested AND cancel_sent AND NOT stop_sent AND ended_at IS NULL
          RETURNING id
        `;

        for (const { id } of yield* decodeIds(rows))
          yield* FiberMap.remove(workers, id);
      });

      /** The worker of a paused run ended after its current work, or it crashed. */
      const suspendPausedRuns = Effect.gen(function* () {
        const rows = yield* sql`
          SELECT id FROM runs WHERE is_paused AND status = 'running'
        `;

        for (const { id } of yield* decodeIds(rows)) {
          if (yield* FiberMap.has(workers, id)) continue;

          yield* Effect.gen(function* () {
            const suspended = yield* sql`
              UPDATE runs SET status = 'suspended'
              WHERE id = ${id} AND is_paused AND status = 'running'
              RETURNING id
            `;
            if (suspended.length > 0)
              yield* insertEvent(id, { _tag: "Suspended" });
          }).pipe(sql.withTransaction);
        }
      });

      const startProcessWorkers = Effect.gen(function* () {
        const rows = yield* sql`
          SELECT id FROM runs
          WHERE NOT is_paused AND (
            status IN ('queued', 'running')
            OR (status = 'suspended' AND id::text IN (${selectRunsWithWork(sql)}))
          )
          ORDER BY created_at, id
        `;

        for (const { id } of yield* decodeIds(rows)) {
          if ((yield* FiberMap.size(workers)) >= options.maxActiveRuns) return;

          const supervised = supervise(id).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("Cannot supervise the worker", cause).pipe(
                Effect.annotateLogs({ runId: id }),
              ),
            ),
          );
          yield* FiberMap.run(workers, id, supervised, { onlyIfMissing: true });
        }
      });

      // Polling also finds a message that arrived while the last worker of the run was exiting.
      yield* killStoppedWorkers.pipe(
        Effect.andThen(suspendPausedRuns),
        Effect.andThen(startProcessWorkers),
        Effect.catchCause((cause) =>
          Effect.logError("Cannot look for runs that can continue", cause),
        ),
        Effect.repeat(Schedule.spaced("200 millis")),
        Effect.forkScoped,
      );
    }),
  ).pipe(Layer.provide(Bundles.layer));
