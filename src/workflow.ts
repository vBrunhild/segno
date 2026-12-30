/** What a workflow author needs, and how a worker runs the result. */
import {
  Cause,
  Effect,
  Exit,
  type Layer,
  Option,
  Schedule,
  Schema,
  type Scope,
} from "effect";
import { ClusterSchema } from "effect/cluster";
import { SqlClient } from "effect/sql";
import {
  Activity,
  DurableDeferred,
  Workflow,
  WorkflowEngine,
} from "effect/workflow";
import type { Models } from "./agent/models.ts";
import type { RunBudget } from "./agent/run-budget.ts";
import { CostLimit, InvalidInput, RunId } from "./api.ts";
import { shardGroupOfRun } from "./engine.ts";
import { ProcessWorker, retryOrStop } from "./process-worker-service.ts";
import { insertEvent, RunEvents } from "./run-events.ts";
import { claimName } from "./used-names.ts";
import type { RunVms } from "./vm/run-vms.ts";

export const approvalSignal = (name: string) =>
  DurableDeferred.make(`approval/${name}`);

export const isApprovalName = (name: string) => /^[\w .-]{1,60}$/.test(name);

/**
 * Suspends the run until a person approves. The name is unique in the workflow, and has at most
 * 60 letters, digits, spaces, dots, dashes and underscores. The person decides from the name, so
 * never put text from an agent in it.
 */
export const waitForApproval = Effect.fn("waitForApproval")(function* (
  name: string,
) {
  if (!isApprovalName(name))
    return yield* Effect.die(`"${name}" is not a valid approval name`);

  yield* claimName(`approval "${name}"`);

  const { executionId } = yield* WorkflowEngine.WorkflowInstance;
  const runId = RunId.make(executionId);
  const sql = yield* SqlClient.SqlClient;

  // The server accepts only an approval that a run asked for.
  yield* Effect.gen(function* () {
    const added = yield* sql`
      INSERT INTO approvals (run_id, name) VALUES (${runId}, ${name})
      ON CONFLICT DO NOTHING
      RETURNING name
    `;
    if (added.length === 0) return;

    yield* insertEvent(runId, { _tag: "ApprovalRequested", approval: name });
  }).pipe(sql.withTransaction, retryOrStop);

  yield* DurableDeferred.await(approvalSignal(name));
});

/**
 * Runs an effect once and saves its result. The name is unique in the run. An approval or a
 * cancel waits until the step ends, because an interrupted step would run a second time.
 */
export const step = Effect.fn("step")(function* <
  R,
  Success extends Schema.Constraint = Schema.Void,
  Error extends Schema.Constraint = Schema.Never,
>(options: {
  readonly name: string;
  readonly success?: Success;
  readonly error?: Error;
  readonly execute: Effect.Effect<Success["Type"], Error["Type"], R>;
}) {
  const { name, success, error, execute } = options;
  const events = yield* RunEvents;
  const attempt = yield* Activity.CurrentAttempt;
  yield* claimName(`step "${name}" (attempt ${attempt})`);
  const { work } = yield* ProcessWorker;

  return yield* Activity.make({
    name,
    success,
    error,
    interruptRetryPolicy: Schedule.recurs(0),
    execute: events.record({ _tag: "StepStarted", step: name }).pipe(
      Effect.andThen(execute),
      Effect.onExit((exit) =>
        events.record({
          _tag: "StepEnded",
          step: name,
          failure: Exit.isSuccess(exit) ? null : Cause.pretty(exit.cause),
        }),
      ),
    ),
  }).pipe(Effect.uninterruptible, work);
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
    | RunEvents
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

/** What the code of a workflow can use. */
export type WorkflowServices =
  | WorkflowEngine.WorkflowEngine
  | WorkflowEngine.WorkflowInstance
  | SqlClient.SqlClient
  | RunVms
  | Models
  | RunBudget
  | RunEvents
  | ProcessWorker
  | Scope.Scope;

export type DefinedWorkflow = {
  readonly _tag: "DefinedWorkflow";
  readonly name: string;
  readonly description: string;

  /** Undefined if the workflow uses the default limit of the server. */
  readonly costLimit: CostLimit | undefined;

  /** Validates the input and returns the key that identifies the work. */
  readonly workKey: (input: Schema.Json) => Effect.Effect<string, InvalidInput>;

  /** The server sends messages to a run under the full name, so the worker must use it too. */
  readonly runnable: (fullName: string) => RunnableWorkflow;
};

type Plain = {
  readonly DecodingServices: never;
  readonly EncodingServices: never;
};

/** Throws if the cost limit is not valid. */
export function defineWorkflow<
  Input extends Workflow.AnyStructSchema & Plain,
  Output extends Schema.Top & Plain,
  Errors extends Schema.Top & Plain = Schema.Never,
>(options: {
  readonly name: string;

  /** People and agents choose a workflow by its description. */
  readonly description: string;

  readonly input: Input;
  readonly output: Output;
  readonly errors?: Errors;

  /** Two inputs with the same result are the same work, which Segno does only once. */
  readonly sameWork: (input: Input["Type"]) => string;

  /** In dollars, for each run. */
  readonly costLimit?: number;

  readonly run: (
    input: Input["Type"],
  ) => Effect.Effect<Output["Type"], Errors["Type"], WorkflowServices>;
}): DefinedWorkflow {
  const { name, description, input, output, errors, sameWork, run } = options;
  const decodeInput = Schema.decodeUnknownEffect(Schema.toCodecJson(input));

  return {
    _tag: "DefinedWorkflow",
    name,
    description,
    costLimit:
      options.costLimit === undefined
        ? undefined
        : CostLimit.make(options.costLimit),

    workKey: (json) =>
      decodeInput(json).pipe(
        Effect.map((decoded) => sameWork(decoded)),
        Effect.mapError(
          (error) =>
            new InvalidInput({ workflow: name, reason: error.message }),
        ),
      ),

    runnable: (fullName) => {
      // TypeScript cannot resolve the conditional type of the payload for a generic schema.
      const definition = Workflow.make(fullName, {
        payload: input,
        success: output,
        error: errors,
        idempotencyKey: sameWork,
      }) as unknown as Workflow.Workflow<string, Input, Output, Errors>;

      return makeRunnable(definition, run);
    },
  };
}

function makeRunnable<
  Input extends Workflow.AnyStructSchema & Plain,
  Output extends Schema.Top & Plain,
  Errors extends Schema.Top & Plain,
>(
  definition: Workflow.Workflow<string, Input, Output, Errors>,
  run: (
    input: Input["Type"],
  ) => Effect.Effect<Output["Type"], Errors["Type"], WorkflowServices>,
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
    layer: workflow.toLayer((input) => run(input)),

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
