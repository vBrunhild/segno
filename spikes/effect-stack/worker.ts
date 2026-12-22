/** Works on one run until it ends or waits, then exits. The last line of output is a WorkerReport. */
import { PgClient } from "@effect/sql-pg";
import { SQL } from "bun";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { Digest } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { ClusterSchema } from "effect/cluster";
import { DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Worker } from "./agent.ts";
import { clientLayer, workerLayer, type WriteHook } from "./engine.ts";
import {
  Approval,
  fakeModelLayer,
  FixIssue,
  Sleep,
  workflowsLayer,
} from "./workflows.ts";

export type WorkerOptions = {
  readonly socket: string;
  readonly runId: string;
  /** Holds the log. */
  readonly directory: string;
  readonly workflow: "FixIssue" | "Sleep";
  /** Writes this for the run and exits, without the lock and without working on the run. */
  readonly send?: "start" | "approve" | "cancel";
  /** Kills this process with SIGKILL before or after a write. The first write is 1. */
  readonly kill?: { readonly write: number; readonly when: "before" | "after" };
  /** Milliseconds before each model reply. */
  readonly modelDelay?: number;
};
export type WorkerReport = {
  readonly writes: number;
  readonly status: "waiting" | "succeeded" | "failed" | "interrupted";
  readonly result?: string;
  /** When a sleeping run needs a worker again. */
  readonly wakeAt?: number;
};
export const EXIT_LOCKED = 3;

const PRICES = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };

const die = () => {
  process.kill(process.pid, "SIGKILL");
  return Effect.never;
};

const databaseLayer = (options: WorkerOptions) =>
  Layer.mergeAll(
    PgClient.layer({
      host: dirname(options.socket),
      username: "segno",
      database: "postgres",
      maxConnections: 3,
    }),
    Digest.layerWebCrypto,
  );

/** Postgres releases the lock when this process ends. A lost lock ends the process. */
async function lockRun(options: WorkerOptions): Promise<boolean> {
  const connection = new SQL({
    adapter: "postgres",
    path: options.socket,
    username: "segno",
    database: "postgres",
    max: 1,
    idleTimeout: 0,
    onclose: () => process.kill(process.pid, "SIGKILL"),
  });
  const [row] =
    await connection`SELECT pg_try_advisory_lock(hashtextextended(${options.runId}, 0)) AS locked`;
  return row.locked;
}

const send = (
  options: WorkerOptions,
  action: NonNullable<WorkerOptions["send"]>,
) =>
  Effect.gen(function* () {
    const engine = yield* WorkflowEngine.WorkflowEngine;
    const executionId = options.runId;
    if (action === "start")
      yield* engine.execute({ FixIssue, Sleep }[options.workflow], {
        executionId,
        payload: { issue: 1 },
        discard: true,
      });
    // The server has no workflow code. Without this stub the engine saves the message in the
    // default shard group, where no worker reads it, and reports no error.
    const workflow = Workflow.make(options.workflow, {
      payload: {},
      idempotencyKey: () => executionId,
    }).annotate(ClusterSchema.ShardGroup, (runId) => runId);
    yield* engine.register(workflow, () => Effect.never);
    if (action === "approve")
      yield* DurableDeferred.succeed(Approval, {
        token: DurableDeferred.tokenFromExecutionId(Approval, {
          workflow,
          executionId,
        }),
        value: "approved",
      });
    if (action === "cancel") yield* engine.interrupt(workflow, executionId);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      clientLayer(options.runId).pipe(
        Layer.provideMerge(databaseLayer(options)),
      ),
    ),
  );

const work = (options: WorkerOptions) => {
  const record = (event: string) =>
    appendFileSync(join(options.directory, "log"), `${event}\n`);
  let writes = 0;
  const hook: WriteHook = (write, when, saved) =>
    Effect.suspend(() => {
      writes = Math.max(writes, write);
      if (when === "after" && saved !== undefined) record(`saved ${saved}`);
      return options.kill?.write === write && options.kill.when === when
        ? die()
        : Effect.void;
    });

  /** The run needs no process when it has no message that is due. This reads a private table of Effect. */
  const untilIdle = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (;;) {
      const now = Date.now();
      const [row] = yield* sql<{ due: number; next: string | null }>`
        SELECT count(*) FILTER (WHERE deliver_at IS NULL OR deliver_at <= ${now})::int AS due,
               min(deliver_at) FILTER (WHERE deliver_at > ${now})::text AS next
        FROM cluster_messages WHERE entity_id = ${options.runId} AND NOT processed`;
      if (row!.due === 0)
        return row!.next === null ? undefined : Number(row!.next);
      yield* Effect.sleep("10 millis");
    }
  });

  return Effect.gen(function* () {
    const engine = yield* WorkflowEngine.WorkflowEngine;
    const wakeAt = yield* untilIdle;
    const state = yield* engine.poll(
      { FixIssue, Sleep }[options.workflow],
      options.runId,
    );
    if (Option.isNone(state) || state.value._tag === "Suspended")
      return { writes, status: "waiting", wakeAt } as const;
    const { exit } = state.value;
    if (Exit.isSuccess(exit))
      return { writes, status: "succeeded", result: exit.value } as const;
    return {
      writes,
      status: Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "failed",
      result: Cause.pretty(exit.cause),
    } as const;
  }).pipe(
    Effect.provide(
      workflowsLayer(record).pipe(
        Layer.provide([
          fakeModelLayer(record, options.modelDelay ?? 0),
          Layer.succeed(Worker, { id: crypto.randomUUID(), prices: PRICES }),
        ]),
        Layer.provideMerge(workerLayer(options.runId, hook)),
        Layer.provideMerge(databaseLayer(options)),
      ),
    ),
  );
};

if (import.meta.main) {
  const options = JSON.parse(process.argv[2]!) as WorkerOptions;
  if (options.send !== undefined) {
    await Effect.runPromise(send(options, options.send));
    process.exit(0);
  }
  if (!(await lockRun(options))) process.exit(EXIT_LOCKED);
  const report: WorkerReport = await Effect.runPromise(work(options));
  console.log(JSON.stringify(report));
  process.exit(0);
}
