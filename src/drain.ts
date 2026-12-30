/** Lets a person ask a workflow to finish its current work and to start no new work. */
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { WorkflowEngine } from "effect/workflow";
import { retryOrStop } from "./process-worker-service.ts";
import { step } from "./workflow.ts";

const decodeRequested = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ isRequested: Schema.Boolean })]),
);

/**
 * Whether a person asked the run to drain. A person can ask only after the first call. The answer
 * is saved, so give each call a name that is unique in the run.
 */
export const isDrainRequested = Effect.fn("isDrainRequested")(function* (
  name: string,
) {
  const { executionId } = yield* WorkflowEngine.WorkflowInstance;
  const sql = yield* SqlClient.SqlClient;

  return yield* step({
    name: `drain/${name}`,
    success: Schema.Boolean,
    execute: sql`
      UPDATE runs SET can_drain = true WHERE id = ${executionId}
      RETURNING drain_requested AS "isRequested"
    `.pipe(
      Effect.flatMap((rows) => decodeRequested(rows)),
      Effect.map(([{ isRequested }]) => isRequested),
      retryOrStop,
    ),
  });
});
