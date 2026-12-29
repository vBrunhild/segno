/** Sends messages to a run. A worker does not have to be active. */
import { Effect } from "effect";
import { ClusterSchema } from "effect/cluster";
import { DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import { limitChangedSignal } from "../agent/run-budget.ts";
import type { Run } from "../api.ts";
import { childEndedSignal } from "../child-runs.ts";
import { clientEngineLayer, shardGroupOfRun } from "../engine.ts";
import { approvalSignal } from "../workflow.ts";

type Receiver = Pick<Run, "id" | "workflow">;

/**
 * The server has no workflow code, so it registers a stub. Without it, the engine saves the
 * message where no worker reads it and reports no error.
 */
const withStub = <A, E>(
  run: Receiver,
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

const sendSignal = (run: Receiver, signal: ReturnType<typeof approvalSignal>) =>
  withStub(run, (workflow) =>
    DurableDeferred.succeed(signal, {
      token: DurableDeferred.tokenFromExecutionId(signal, {
        workflow,
        executionId: run.id,
      }),
      value: undefined,
    }),
  );

export const sendApproval = Effect.fn("sendApproval")(
  (run: Receiver, name: string) => sendSignal(run, approvalSignal(name)),
);

export const sendLimitChanged = Effect.fn("sendLimitChanged")(
  (run: Receiver, check: string) => sendSignal(run, limitChangedSignal(check)),
);

export const sendChildEnded = Effect.fn("sendChildEnded")(
  (run: Receiver, check: string) => sendSignal(run, childEndedSignal(check)),
);

export const sendCancel = Effect.fn("sendCancel")((run: Receiver) =>
  withStub(run, (workflow) =>
    WorkflowEngine.WorkflowEngine.use((engine) =>
      engine.interrupt(workflow, run.id),
    ),
  ),
);
