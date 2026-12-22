/** Saves tasks and runs, and decides if a task starts a new run. */
import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  type InvalidInput,
  type NoRuleForKind,
  Run,
  type RunId,
  RunNotFound,
  type Submission,
  type UnknownWorkflow,
} from "../api.ts";
import type { Registry } from "../registry.ts";

const RunRow = Schema.Struct({
  ...Run.fields,
  createdAt: Schema.DateTimeUtcFromDate,
});

const decodeRuns = Schema.decodeUnknownEffect(Schema.Array(RunRow));

export class Runs extends Context.Service<
  Runs,
  {
    /** `created` is false if the task belongs to a run that already exists. */
    submit(
      submission: Submission,
    ): Effect.Effect<
      { readonly run: Run; readonly created: boolean },
      NoRuleForKind | UnknownWorkflow | InvalidInput
    >;

    /** Newest first. */
    readonly list: Effect.Effect<ReadonlyArray<Run>>;

    get(id: RunId): Effect.Effect<Run, RunNotFound>;
  }
>()("segno/server/Runs") {
  static readonly layer = (registry: Registry) =>
    Layer.effect(
      Runs,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const columns = sql.literal(
          `runs.id, runs.workflow, runs.attempt, runs.status, runs.input, runs.created_at AS "createdAt"`,
        );

        const save = Effect.fn("Runs.save")(function* (
          submission: Submission,
          workflow: string,
          workKey: string,
        ) {
          // Submissions for the same work wait for each other, so only one of them starts a run.
          yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([workflow, workKey])}, 0))`;

          const [received] = yield* sql`
            SELECT ${columns} FROM tasks JOIN runs ON runs.id = tasks.run_id
            WHERE tasks.request_id = ${submission.requestId}
          `.pipe(Effect.flatMap((rows) => decodeRuns(rows)));

          if (received) return { run: received, created: false };

          const [latest] = yield* sql`
            SELECT ${columns} FROM runs
            WHERE workflow = ${workflow} AND work_key = ${workKey}
            ORDER BY attempt DESC LIMIT 1
          `.pipe(Effect.flatMap((rows) => decodeRuns(rows)));

          const input = JSON.stringify(submission.input);
          const reuse = latest && !startsNewRun(latest, submission.again);

          const [run] = reuse
            ? [latest]
            : yield* sql`
                INSERT INTO runs (workflow, work_key, attempt, status, input)
                VALUES (${workflow}, ${workKey}, ${(latest?.attempt ?? 0) + 1}, 'queued', ${input}::text::json)
                RETURNING ${columns}
              `.pipe(Effect.flatMap((rows) => decodeRuns(rows)));

          if (!run) return yield* Effect.die("INSERT returned no run");

          const { by, name } = submission.target;
          yield* sql`
            INSERT INTO tasks (request_id, kind, input, run_id)
            VALUES (${submission.requestId}, ${by === "kind" ? name : null}, ${input}::text::json, ${run.id})
          `;

          return { run, created: !reuse };
        });

        return Runs.of({
          submit: Effect.fn("Runs.submit")(function* (submission) {
            const workflow = yield* registry.resolve(submission.target);
            const workKey = yield* workflow.workKey(submission.input);

            return yield* save(submission, workflow.name, workKey).pipe(
              sql.withTransaction,
              Effect.orDie,
            );
          }),

          list: sql`SELECT ${columns} FROM runs ORDER BY created_at DESC, id`.pipe(
            Effect.flatMap((rows) => decodeRuns(rows)),
            Effect.orDie,
          ),

          get: Effect.fn("Runs.get")(function* (id) {
            const [run] =
              yield* sql`SELECT ${columns} FROM runs WHERE id = ${id}`.pipe(
                Effect.flatMap((rows) => decodeRuns(rows)),
                Effect.orDie,
              );

            return run ?? (yield* new RunNotFound({ id }));
          }),
        });
      }),
    );
}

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
