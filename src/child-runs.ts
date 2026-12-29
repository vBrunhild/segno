/** Lets a workflow start other runs and wait for them. The server does the start. */
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { DurableDeferred, WorkflowEngine } from "effect/workflow";
import { RunId, WorkflowName } from "./api.ts";
import { retryOrStop } from "./process-worker-service.ts";
import { claimName } from "./used-names.ts";
import { step } from "./workflow.ts";

/** The name of a child run in its parent. Only `startRun` makes one. */
export const ChildRun = Schema.String.pipe(Schema.brand("ChildRun"));
export type ChildRun = typeof ChildRun.Type;

const costs = { cost: Schema.Finite };

export const ChildOutcome = Schema.TaggedUnion({
  Succeeded: { result: Schema.Json, ...costs },
  Failed: { failure: Schema.String, ...costs },
  Cancelled: { failure: Schema.String, ...costs },

  /** The run did not start, for example because the workflow does not exist. */
  Refused: { reason: Schema.String },
});
export type ChildOutcome = typeof ChildOutcome.Type;

const EndedChild = Schema.Struct({ run: ChildRun, outcome: ChildOutcome });

/** The server completes it after one of the child runs of this check ended. */
export const childEndedSignal = (check: string) =>
  DurableDeferred.make(`child-run/${check}`);

/**
 * Starts a run of a live workflow. The name is unique in the parent. If the same work is already in
 * progress or done, the child is that run. When the parent ends, Segno cancels the runs that it
 * started and that still work.
 */
export const startRun = Effect.fn("startRun")(function* (options: {
  readonly name: string;

  /** The full name `<repository>/<Name>`. */
  readonly workflow: string;
  readonly input: Schema.Json;

  /** Start a new run although the last run for the same work succeeded. */
  readonly again?: boolean;
}) {
  const { name, input, again = false } = options;
  const workflow = WorkflowName.make(options.workflow);
  yield* claimName(`child run "${name}"`);

  const { executionId } = yield* WorkflowEngine.WorkflowInstance;
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    INSERT INTO child_runs (parent_id, name, workflow, input, again)
    VALUES (${executionId}, ${name}, ${workflow}, ${JSON.stringify(input)}::text::json, ${again})
    ON CONFLICT DO NOTHING
  `.pipe(retryOrStop);

  return ChildRun.make(name);
});

/**
 * Suspends the run until one of the child runs ends. The name is unique in the workflow. Leave out
 * the runs that an earlier wait returned, because their result is still there.
 */
export const waitForAnyRun = Effect.fn("waitForAnyRun")(function* (options: {
  readonly name: string;
  readonly runs: ReadonlyArray<ChildRun>;
}) {
  const { name, runs } = options;
  if (runs.length === 0)
    return yield* Effect.die(
      new Error(`The wait "${name}" has no child runs, so it would never end`),
    );

  const { executionId } = yield* WorkflowEngine.WorkflowInstance;
  const parentId = RunId.make(executionId);

  for (let round = 1; ; round++) {
    const check = `${name}/${round}`;

    const ended = yield* step({
      name: `wait/${check}`,
      success: Schema.NullOr(EndedChild),
      execute: findEnded({ parentId, check, runs }),
    });
    if (ended !== null) return ended;

    yield* DurableDeferred.await(childEndedSignal(check));
  }
});

/** Saves the wait if no child run ended. The server then sends the signal of this check. */
const findEnded = Effect.fn("findEnded")(function* (options: {
  readonly parentId: RunId;
  readonly check: string;
  readonly runs: ReadonlyArray<ChildRun>;
}) {
  const { parentId, check, runs } = options;
  const sql = yield* SqlClient.SqlClient;

  return yield* Effect.gen(function* () {
    // After a cancel, the parent must not continue with the results of its cancelled child runs.
    const [child] = yield* sql`
      SELECT child.name, child.refusal, run.status, run.result, run.failure,
        (SELECT coalesce(sum(cost), 0) FROM model_requests WHERE run_id = run.id) AS cost
      FROM child_runs child
      JOIN runs parent ON parent.id = child.parent_id
      LEFT JOIN runs run ON run.id = child.run_id
      WHERE child.parent_id = ${parentId}
        AND child.name IN ${sql.in(runs)}
        AND (child.refusal IS NOT NULL OR run.ended_at IS NOT NULL)
        AND NOT parent.cancel_requested
      ORDER BY run.ended_at NULLS FIRST, child.name
      LIMIT 1
    `.pipe(Effect.flatMap((rows) => decodeEnded(rows)));
    if (child !== undefined)
      return { run: child.name, outcome: outcomeOf(child) };

    yield* sql`
      INSERT INTO child_run_waits (parent_id, name, runs)
      VALUES (${parentId}, ${check}, ${JSON.stringify(runs)}::text::jsonb)
      ON CONFLICT DO NOTHING
    `;

    return null;
  }).pipe(sql.withTransaction, retryOrStop);
});

const EndedRow = Schema.Union([
  Schema.Struct({ name: ChildRun, refusal: Schema.String }),
  Schema.Struct({
    name: ChildRun,
    refusal: Schema.Null,
    status: Schema.Literal("succeeded"),
    result: Schema.Json,
    ...costs,
  }),
  Schema.Struct({
    name: ChildRun,
    refusal: Schema.Null,
    status: Schema.Literals(["failed", "cancelled"]),
    failure: Schema.String,
    ...costs,
  }),
]);

const decodeEnded = Schema.decodeUnknownEffect(Schema.Array(EndedRow));

function outcomeOf(child: typeof EndedRow.Type): ChildOutcome {
  if (child.refusal !== null) return { _tag: "Refused", reason: child.refusal };

  const { cost } = child;
  switch (child.status) {
    case "succeeded":
      return { _tag: "Succeeded", result: child.result, cost };

    case "failed":
      return { _tag: "Failed", failure: child.failure, cost };

    case "cancelled":
      return { _tag: "Cancelled", failure: child.failure, cost };
  }
}
