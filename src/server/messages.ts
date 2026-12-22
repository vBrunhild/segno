/** Sends messages to a run. A worker does not have to be active. */
import { Effect } from "effect";
import { ClusterSchema } from "effect/cluster";
import { DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import type { Run } from "../api.ts";
import { clientEngineLayer, shardGroupOfRun } from "../engine.ts";
import { approvalSignal } from "../workflow.ts";

/**
 * The server has no workflow code, so it registers a stub. Without it, the engine saves the
 * message where no worker reads it and reports no error.
 */
const withStub = <A, E>(
  run: Run,
  send: (
    stub: Workflow.Any,
  ) => Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>,
) =>
  Effect.gen(function* () {
    const engine = yield* WorkflowEngine.WorkflowEngine;
    const stub = Workflow.make(run.workflow, {
      payload: {},
      idempotencyKey: () => run.id,
    }).annotate(ClusterSchema.ShardGroup, shardGroupOfRun);

    yield* engine.register(stub, () => Effect.never);

    return yield* send(stub);
  }).pipe(
    Effect.scoped,
    // Without `local`, messages for two runs at the same time would share one engine.
    Effect.provide(clientEngineLayer(run.id), { local: true }),
  );

export const sendApproval = Effect.fn("sendApproval")(
  (run: Run, name: string) =>
    withStub(run, (workflow) => {
      const signal = approvalSignal(name);

      return DurableDeferred.succeed(signal, {
        token: DurableDeferred.tokenFromExecutionId(signal, {
          workflow,
          executionId: run.id,
        }),
        value: undefined,
      });
    }),
);

export const sendCancel = Effect.fn("sendCancel")((run: Run) =>
  withStub(run, (workflow) =>
    WorkflowEngine.WorkflowEngine.use((engine) =>
      engine.interrupt(workflow, run.id),
    ),
  ),
);
