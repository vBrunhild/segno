/** Saves tasks and runs, and decides if a task starts a new run. */
import type { BunServices } from "@effect/platform-bun";
import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient, type SqlError, type Statement } from "effect/sql";
import {
  ApprovalNotFound,
  type ApiKeyChoice,
  type BundleFailed,
  ControlNotPossible,
  type Conversation,
  type CostLimit,
  type InvalidInput,
  Run,
  type RequestId,
  RunEnded,
  type RunEvent,
  type RunId,
  RunNotFound,
  RunSummary,
  SavedRunEvent,
  type Submission,
  type Trial,
  type UnknownApiKey,
  type UnknownWorkflow,
  type WorkflowName,
  type WorkflowVersion,
} from "../api.ts";
import { workOf } from "../bundle-process.ts";
import { selectNextTimer, selectStepReplies } from "../engine.ts";
import { insertEvent } from "../run-events.ts";
import { type ReadApiKeys, requireApiKeys } from "./api-keys.ts";
import { Bundles } from "./bundles.ts";
import { conversationOf } from "./conversations.ts";
import { sendApproval, sendLimitChanged } from "./messages.ts";

const dates = {
  createdAt: Schema.DateTimeUtcFromDate,
  endedAt: Schema.NullOr(Schema.DateTimeUtcFromDate),
  wakesAt: Schema.NullOr(Schema.DateTimeUtcFromDate),
};

const decodeRunRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...Run.fields, ...dates })),
);

const decodeSummaries = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...RunSummary.fields, ...dates })),
);

const MOST_EVENTS = 1000;

const decodeEvents = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...SavedRunEvent.fields,
      createdAt: Schema.DateTimeUtcFromDate,
    }),
  ),
);

const decodeChecks = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ name: Schema.String })),
);

const decodeStepReplies = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ name: Schema.String, reply: Schema.String })),
);

const decodeRuns = Effect.flatMap((rows: unknown) => decodeRunRows(rows));

export class Runs extends Context.Service<
  Runs,
  {
    /** `created` is false if the task belongs to a run that already exists. */
    submit(
      submission: Submission,
    ): Effect.Effect<
      { readonly run: Run; readonly created: boolean },
      UnknownWorkflow | InvalidInput | UnknownApiKey | BundleFailed
    >;

    /** The run records its parent if this submission creates it. It uses the keys of its parent. */
    submitChild(
      submission: Submission,
      parentId: RunId,
    ): Effect.Effect<
      { readonly run: Run; readonly created: boolean },
      UnknownWorkflow | InvalidInput | BundleFailed
    >;

    /** `created` is false if the server already received this request. */
    try(
      trial: Trial,
    ): Effect.Effect<
      { readonly run: Run; readonly created: boolean },
      InvalidInput | UnknownApiKey | BundleFailed
    >;

    /** Runs in progress first, then ended runs. Newest first in both groups. */
    readonly list: Effect.Effect<ReadonlyArray<RunSummary>>;

    get(id: RunId): Effect.Effect<Run, RunNotFound>;

    /** The events after this number, oldest first, at most `MOST_EVENTS`. */
    events(
      id: RunId,
      after: number,
    ): Effect.Effect<ReadonlyArray<SavedRunEvent>, RunNotFound>;

    /** Empty if the agent has no saved step with this `ask`. */
    conversation(
      id: RunId,
      agent: string,
      ask: string,
    ): Effect.Effect<Conversation, RunNotFound>;

    approve(
      id: RunId,
      approval: string,
    ): Effect.Effect<void, RunNotFound | RunEnded | ApprovalNotFound>;

    /** The run continues if it waits for a higher limit. */
    setCostLimit(
      id: RunId,
      costLimit: CostLimit,
    ): Effect.Effect<void, RunNotFound | RunEnded>;

    /** Also pauses the child runs in progress. Each run finishes its current work first. */
    pause(
      id: RunId,
    ): Effect.Effect<void, RunNotFound | RunEnded | ControlNotPossible>;

    /** Also resumes the child runs. */
    resume(id: RunId): Effect.Effect<void, RunNotFound | RunEnded>;

    /** Asks the workflow to finish its current work and to start no new work. */
    drain(
      id: RunId,
    ): Effect.Effect<void, RunNotFound | RunEnded | ControlNotPossible>;

    /** Like `cancel`, but interrupts the current work, also of the child runs. */
    stop(id: RunId): Effect.Effect<void, RunNotFound | RunEnded>;

    /** Returns when the request is saved. The relay then sends it, first to the child runs. */
    cancel(id: RunId): Effect.Effect<void, RunNotFound | RunEnded>;
  }
>()("segno/server/Runs") {
  static readonly layer = (options: {
    readonly defaultCostLimit: CostLimit;
    readonly readApiKeys: ReadApiKeys;
  }) =>
    Layer.effect(
      Runs,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const bundles = yield* Bundles;
        const services = yield* Effect.context<BunServices.BunServices>();

        const { defaultCostLimit, readApiKeys } = options;

        const checkApiKeys = Effect.fn("Runs.checkApiKeys")(function* (
          choice: ApiKeyChoice = {},
        ) {
          if (Object.keys(choice).length === 0) return;

          yield* requireApiKeys(yield* Effect.orDie(readApiKeys), choice);
        });

        const summaryColumns = sql`${sql.literal(
          `runs.id, runs.parent_id AS "parentId",
          (SELECT name FROM child_runs WHERE parent_id = runs.parent_id AND run_id = runs.id LIMIT 1) AS name,
          runs.workflow, runs.work_key IS NULL AS "isTrial", runs.api_keys AS "apiKeys", runs.attempt, runs.status, runs.created_at AS "createdAt", runs.ended_at AS "endedAt",
          runs.cost_limit AS "costLimit",
          runs.is_paused AS "isPaused",
          CASE WHEN runs.drain_requested THEN 'requested' WHEN runs.can_drain THEN 'possible' ELSE 'unsupported' END AS drain,
          CASE WHEN runs.ended_at IS NOT NULL THEN NULL WHEN runs.stop_requested THEN 'stop' WHEN runs.cancel_requested THEN 'cancel' END AS "endRequest",
          (SELECT coalesce(json_agg(name ORDER BY requested_at, name), '[]') FROM approvals
            WHERE run_id = runs.id AND given_at IS NULL AND runs.ended_at IS NULL) AS "pendingApprovals",
          (SELECT coalesce(json_agg(json_build_object('name', child.name, 'id', child.run_id) ORDER BY child.requested_at, child.name), '[]')
            FROM child_runs child LEFT JOIN runs child_run ON child_run.id = child.run_id
            WHERE child.parent_id = runs.id AND runs.status = 'suspended'
              AND child.refusal IS NULL AND child_run.ended_at IS NULL
              AND EXISTS (SELECT 1 FROM child_run_waits wait
                WHERE wait.parent_id = runs.id AND NOT wait.is_signalled AND wait.runs @> to_jsonb(child.name))) AS "awaitedRuns",
          CASE WHEN runs.status = 'running' THEN
            (SELECT json_build_object('number', number, 'createdAt', created_at, 'event', event) FROM run_events
              WHERE run_id = runs.id AND event->>'_tag' <> 'LogWritten'
              ORDER BY number DESC LIMIT 1)
          END AS "lastEvent",
          (SELECT coalesce(sum(cost), 0) FROM model_requests WHERE run_id = runs.id) AS cost,
          NOT EXISTS (SELECT 1 FROM model_requests WHERE run_id = runs.id AND cost IS NULL) AS "isCostComplete"`,
        )},
          CASE WHEN runs.status = 'suspended'
            THEN (${selectNextTimer(sql, sql.literal("runs.id::text"))})
          END AS "wakesAt"`;
        const columns = sql`${summaryColumns}, runs.input, runs.result, runs.failure,
          (SELECT coalesce(json_agg(json_build_object('name', name, 'widget', widget) ORDER BY first_shown_at, name), '[]')
            FROM widgets WHERE run_id = runs.id) AS widgets`;

        const findReceived = (requestId: RequestId) =>
          sql`
            SELECT ${columns} FROM tasks JOIN runs ON runs.id = tasks.run_id
            WHERE tasks.request_id = ${requestId}
          `.pipe(decodeRuns);

        const save = Effect.fn("Runs.save")(function* (
          task: Omit<Submission, "workflow">,
          work: {
            readonly name: WorkflowName;
            readonly version: WorkflowVersion;
            /** Null for a trial. */
            readonly workKey: string | null;
            readonly costLimit: CostLimit | null;
            readonly parentId: RunId | null;
          },
        ) {
          const { name, version, workKey, costLimit, parentId } = work;
          const lock =
            workKey === null ? ["trial", task.requestId] : [name, workKey];

          // Tasks for the same work wait for each other, so only one of them starts a run.
          yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(lock)}, 0))`;

          const [received] = yield* findReceived(task.requestId);
          if (received) return { run: received, created: false };

          // In SQL, null is not equal to null, so a trial finds no other run.
          const [latest] = yield* sql`
            SELECT ${columns} FROM runs
            WHERE workflow = ${name} AND work_key = ${workKey}
            ORDER BY attempt DESC LIMIT 1
          `.pipe(decodeRuns);

          const input = JSON.stringify(task.input);
          const reuse = latest && !startsNewRun(latest, task.again);

          const [run] = reuse
            ? [latest]
            : yield* sql`
                INSERT INTO runs (workflow, version, work_key, attempt, status, input, cost_limit, parent_id, api_keys, is_paused)
                VALUES (${name}, ${version}, ${workKey}, ${(latest?.attempt ?? 0) + 1}, 'queued', ${input}::text::json, ${costLimit ?? defaultCostLimit}, ${parentId}, ${JSON.stringify(task.apiKeys ?? {})}::text::jsonb,
                  -- The lock orders this with a pause of the parent, so the pause never misses this run.
                  coalesce((SELECT is_paused FROM runs WHERE id = ${parentId} FOR SHARE), false))
                RETURNING ${columns}
              `.pipe(decodeRuns);

          if (!run) return yield* Effect.die("INSERT returned no run");

          yield* sql`
            INSERT INTO tasks (request_id, source, input, run_id)
            VALUES (${task.requestId}, ${task.source}, ${input}::text::json, ${run.id})
          `;

          return { run, created: !reuse };
        });

        const get = Effect.fn("Runs.get")(function* (id: RunId) {
          const [run] =
            yield* sql`SELECT ${columns} FROM runs WHERE id = ${id}`.pipe(
              decodeRuns,
              Effect.orDie,
            );

          return run ?? (yield* new RunNotFound({ id }));
        });

        const getActive = Effect.fn("Runs.getActive")(function* (id: RunId) {
          const run = yield* get(id);
          if (hasEnded(run))
            return yield* new RunEnded({ id, status: run.status });

          return run;
        });

        /** Saves an event with its change. Nothing can end the run in between. */
        const recordActive = Effect.fn("Runs.recordActive")(
          function* (id: RunId, event: RunEvent, change?: Statement.Fragment) {
            yield* sql`SELECT 1 FROM runs WHERE id = ${id} FOR NO KEY UPDATE`;
            yield* getActive(id);

            if (change) yield* sql`UPDATE runs SET ${change} WHERE id = ${id}`;
            yield* insertEvent(id, event);
          },
          sql.withTransaction,
          Effect.catchTag("SqlError", (error) => Effect.die(error)),
          Effect.provideService(SqlClient.SqlClient, sql),
        );

        /** Changes a run and then its child runs in progress. */
        const recordTree = Effect.fn("Runs.recordTree")(
          function* (
            id: RunId,
            record: (
              run: Run,
            ) => Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>,
          ) {
            yield* sql`SELECT 1 FROM runs WHERE id = ${id} FOR NO KEY UPDATE`;
            yield* record(yield* getActive(id));

            const parents = [id];
            for (const parent of parents) {
              const children = yield* sql`
              SELECT ${columns} FROM runs
              WHERE parent_id = ${parent} AND ended_at IS NULL
              ORDER BY created_at, id
              FOR NO KEY UPDATE
            `.pipe(decodeRuns, Effect.orDie);

              for (const child of children) {
                yield* record(child);
                parents.push(child.id);
              }
            }
          },
          sql.withTransaction,
          Effect.catchTag("SqlError", (error) => Effect.die(error)),
          Effect.provideService(SqlClient.SqlClient, sql),
        );

        const setPaused = Effect.fnUntraced(function* (
          run: Run,
          isPaused: boolean,
        ) {
          if (run.isPaused === isPaused || run.endRequest !== null) return;

          yield* sql`UPDATE runs SET is_paused = ${isPaused} WHERE id = ${run.id}`;
          yield* insertEvent(run.id, {
            _tag: isPaused ? "PauseRequested" : "Resumed",
          });
        });

        const submit = Effect.fn("Runs.submit")(function* (
          submission: Submission,
          parentId: RunId | null,
        ) {
          // The live version can refuse the input of a request that an earlier version accepted.
          const [received] = yield* findReceived(submission.requestId).pipe(
            Effect.orDie,
          );
          if (received) return { run: received, created: false };

          const { version, code } = yield* bundles.live(submission.workflow);
          const work = yield* workOf(code, submission.input).pipe(
            Effect.provide(services),
          );

          return yield* save(submission, { ...work, version, parentId }).pipe(
            sql.withTransaction,
            Effect.orDie,
          );
        });

        return Runs.of({
          submit: Effect.fnUntraced(function* (submission) {
            yield* checkApiKeys(submission.apiKeys);

            return yield* submit(submission, null);
          }),
          submitChild: (submission, parentId) => submit(submission, parentId),

          try: Effect.fn("Runs.try")(function* (trial) {
            const [received] = yield* findReceived(trial.requestId).pipe(
              Effect.orDie,
            );
            if (received) return { run: received, created: false };

            yield* checkApiKeys(trial.apiKeys);
            const work = yield* workOf(trial.code, trial.input).pipe(
              Effect.provide(services),
            );
            const version = yield* bundles.save(trial.code);

            return yield* save(
              { ...trial, again: true },
              { ...work, version, workKey: null, parentId: null },
            ).pipe(sql.withTransaction, Effect.orDie);
          }),

          list: sql`
            SELECT ${summaryColumns} FROM runs
            ORDER BY ended_at IS NOT NULL, created_at DESC, id
          `.pipe(
            Effect.flatMap((rows) => decodeSummaries(rows)),
            Effect.orDie,
          ),

          get,

          events: Effect.fn("Runs.events")(function* (id, after) {
            yield* get(id);

            return yield* sql`
              SELECT number, event, created_at AS "createdAt" FROM run_events
              WHERE run_id = ${id} AND number > ${after}
              ORDER BY number LIMIT ${MOST_EVENTS}
            `.pipe(
              Effect.flatMap((rows) => decodeEvents(rows)),
              Effect.orDie,
            );
          }),

          conversation: Effect.fn("Runs.conversation")(
            function* (id, agent, ask) {
              const { workflow } = yield* get(id);
              const prefix = `agent/${agent}/${ask}/`;
              const steps = yield* selectStepReplies(
                sql,
                { id, workflow },
                prefix,
              ).pipe(
                Effect.flatMap((rows) => decodeStepReplies(rows)),
                Effect.orDie,
              );

              return conversationOf(prefix, steps);
            },
          ),

          approve: Effect.fn("Runs.approve")(function* (id, approval) {
            const run = yield* getActive(id);

            const requests =
              yield* sql`SELECT 1 FROM approvals WHERE run_id = ${id} AND name = ${approval}`.pipe(
                Effect.orDie,
              );
            if (requests.length === 0)
              return yield* new ApprovalNotFound({ id, approval });

            yield* recordActive(id, { _tag: "ApprovalGiven", approval });

            // Not in a transaction: the engine repeats a failed write without a limit, and in a
            // failed transaction each repeat fails too.
            yield* sendApproval(run, approval).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            );

            // Last, so after a crash the approval is still pending and the user can give it again.
            yield* sql`
              UPDATE approvals SET given_at = coalesce(given_at, now())
              WHERE run_id = ${id} AND name = ${approval}
            `.pipe(Effect.orDie);
          }),

          setCostLimit: Effect.fn("Runs.setCostLimit")(
            function* (id, costLimit) {
              const run = yield* getActive(id);

              yield* recordActive(
                id,
                { _tag: "CostLimitChanged", costLimit },
                sql`cost_limit = ${costLimit}`,
              );

              const checks =
                yield* sql`SELECT name FROM cost_limit_checks WHERE run_id = ${id}`.pipe(
                  Effect.flatMap((rows) => decodeChecks(rows)),
                  Effect.orDie,
                );
              yield* Effect.forEach(
                checks,
                ({ name }) => sendLimitChanged(run, name),
                { discard: true },
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
            },
          ),

          pause: Effect.fn("Runs.pause")(function* (id) {
            const { endRequest } = yield* getActive(id);
            if (endRequest !== null)
              return yield* new ControlNotPossible({ id, reason: "ending" });

            yield* recordTree(id, (run) => setPaused(run, true));
          }),

          resume: Effect.fn("Runs.resume")((id) =>
            recordTree(id, (run) => setPaused(run, false)),
          ),

          drain: Effect.fn("Runs.drain")(function* (id) {
            const { drain, endRequest } = yield* getActive(id);
            if (endRequest !== null)
              return yield* new ControlNotPossible({ id, reason: "ending" });
            if (drain === "unsupported")
              return yield* new ControlNotPossible({
                id,
                reason: "drain unsupported",
              });
            if (drain === "requested") return;

            yield* recordActive(
              id,
              { _tag: "DrainRequested" },
              sql`drain_requested = true`,
            );
          }),

          stop: Effect.fn("Runs.stop")((id) =>
            recordTree(
              id,
              Effect.fnUntraced(function* (run) {
                if (run.endRequest === "stop") return;

                yield* sql`
                    UPDATE runs SET stop_requested = true, cancel_requested = true, is_paused = false
                    WHERE id = ${run.id}
                  `;
                yield* insertEvent(run.id, { _tag: "StopRequested" });
              }),
            ),
          ),

          cancel: Effect.fn("Runs.cancel")(function* (id) {
            // The engine ignores a cancel for a run that it has not started. The worker reads this
            // after the start, so it or the message of the relay always arrives.
            yield* recordActive(
              id,
              { _tag: "CancelRequested" },
              // A paused run could not do its cleanup.
              sql`cancel_requested = true, is_paused = false`,
            );
          }),
        });
      }),
    );
}

const hasEnded = ({ status }: Run): boolean =>
  status === "succeeded" || status === "failed" || status === "cancelled";

function startsNewRun(latest: Run, again: boolean): boolean {
  switch (latest.status) {
    case "queued":
    case "running":
    case "suspended":
      return false;

    case "failed":
    case "cancelled":
      return true;

    case "succeeded":
      return again;
  }
}
