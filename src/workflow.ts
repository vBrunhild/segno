/** What a workflow author needs, and how a worker runs the result. */
import {
  Cause,
  Effect,
  Exit,
  type Layer,
  Option,
  Schema,
  type Scope,
} from "effect";
import { ClusterSchema } from "effect/cluster";
import { SqlClient } from "effect/sql";
import {
  DurableDeferred,
  type Workflow,
  WorkflowEngine,
} from "effect/workflow";
import type { Models } from "./agent/models.ts";
import type { RunBudget } from "./agent/run-budget.ts";
import type { RunId } from "./api.ts";
import { shardGroupOfRun } from "./engine.ts";
import { type ProcessWorker, retryOrStop } from "./process-worker-service.ts";
import type { RunVms } from "./vm/run-vms.ts";

export const approvalSignal = (name: string) =>
  DurableDeferred.make(`approval/${name}`);

/** Suspends the run until a person approves. The name is unique in the workflow. */
export const waitForApproval = Effect.fn("waitForApproval")(function* (
  name: string,
) {
  const { executionId } = yield* WorkflowEngine.WorkflowInstance;
  const sql = yield* SqlClient.SqlClient;

  // The server accepts only an approval that a run asked for.
  yield* sql`
    INSERT INTO approvals (run_id, name) VALUES (${executionId}, ${name})
    ON CONFLICT DO NOTHING
  `.pipe(retryOrStop);

  yield* DurableDeferred.await(approvalSignal(name));
});

export type RunOutcome =
  | { readonly status: "suspended" }
  | { readonly status: "succeeded"; readonly result: Schema.Json }
  | { readonly status: "failed" | "cancelled"; readonly failure: string };

export type RunnableWorkflow = {
  readonly name: string;
  readonly layer: Layer.Layer<
    never,
    never,
    | WorkflowEngine.WorkflowEngine
    | SqlClient.SqlClient
    | RunVms
    | Models
    | RunBudget
    | ProcessWorker
  >;

  /** Does nothing if the run already started. */
  readonly start: (
    runId: RunId,
    input: Schema.Json,
  ) => Effect.Effect<void, never, WorkflowEngine.WorkflowEngine>;

  readonly cancel: (
    runId: RunId,
  ) => Effect.Effect<void, never, WorkflowEngine.WorkflowEngine>;

  readonly outcome: (
    runId: RunId,
  ) => Effect.Effect<RunOutcome, never, WorkflowEngine.WorkflowEngine>;
};

type Plain = {
  readonly DecodingServices: never;
  readonly EncodingServices: never;
};

export function implementWorkflow<
  Payload extends Workflow.AnyStructSchema & Plain,
  Success extends Schema.Top & Plain,
  Error extends Schema.Top & Plain,
>(
  definition: Workflow.Workflow<string, Payload, Success, Error>,
  execute: (
    input: Payload["Type"],
  ) => Effect.Effect<
    Success["Type"],
    Error["Type"],
    | WorkflowEngine.WorkflowEngine
    | WorkflowEngine.WorkflowInstance
    | SqlClient.SqlClient
    | RunVms
    | Models
    | RunBudget
    | ProcessWorker
    | Scope.Scope
  >,
): RunnableWorkflow {
  const workflow = definition.annotate(
    ClusterSchema.ShardGroup,
    shardGroupOfRun,
  );

  const decodeInput = Schema.decodeUnknownEffect(
    Schema.toCodecJson(definition.payloadSchema),
  );
  const encodeResult = Schema.encodeUnknownEffect(
    Schema.toCodecJson(definition.successSchema),
  );

  return {
    name: definition._tag,
    layer: workflow.toLayer((input) => execute(input)),

    start: Effect.fn("RunnableWorkflow.start")(function* (runId, input) {
      const engine = yield* WorkflowEngine.WorkflowEngine;
      const payload = yield* decodeInput(input);

      yield* engine.execute(workflow, {
        executionId: runId,
        payload,
        discard: true,
      });
    }, Effect.orDie),

    cancel: (runId) => workflow.interrupt(runId),

    outcome: Effect.fn("RunnableWorkflow.outcome")(function* (
      runId,
    ): Effect.fn.Return<
      RunOutcome,
      Schema.SchemaError,
      WorkflowEngine.WorkflowEngine
    > {
      const state = yield* workflow.poll(runId);
      if (Option.isNone(state) || state.value._tag === "Suspended")
        return { status: "suspended" };

      const { exit } = state.value;
      if (Exit.isSuccess(exit)) {
        const result = yield* encodeResult(exit.value);
        return { status: "succeeded", result };
      }

      if (Cause.hasInterruptsOnly(exit.cause))
        return { status: "cancelled", failure: "The run was cancelled" };

      return { status: "failed", failure: Cause.pretty(exit.cause) };
    }, Effect.orDie),
  };
}
