/** Runs Effect workflows as pi-durable tasks. One run is one task, and its step results are memos of that task. */
import type { Context as ChordContext } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  type AgentChange,
  configure,
  type ConversationId,
  defineSignal,
  defineTask,
  type Harness,
  SubmissionSettled,
  type TaskId,
  type TaskOutcome,
  type TaskRuntime,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import {
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schema,
} from "effect";
import {
  type Activity,
  DurableDeferred,
  Workflow,
  WorkflowEngine,
} from "effect/workflow";

type RunInput = {
  readonly workflow: string;
  readonly executionId: string;
  readonly payload: string;
};
type RunCheckpoint = { readonly phase: "run"; readonly wakes: number };
type ClockInput = {
  readonly runTaskId: TaskId;
  readonly deferred: string;
  readonly until: number;
};
type ClockCheckpoint = { readonly phase: "sleep" } | { readonly phase: "ring" };
type Runtime = Pick<
  TaskRuntime<RunInput, RunCheckpoint, string, object>,
  | "taskId"
  | "memo"
  | "readSignal"
  | "conversation"
  | "commit"
  | "now"
  | "ownedTasks"
  | "abortOwned"
  | "signal"
>;

/** One invocation of a run in this process. */
type Invocation = {
  readonly runtime: Runtime;
  readonly context: ChordContext;
  /** The run is being cancelled: saved steps replay, new steps do not start. */
  readonly cancelling: boolean;
  /** Deferreds that already gave their value to this invocation. */
  readonly resolved: Set<string>;
};

/** Completes a DurableDeferred of a run. The value is an encoded Exit. */
const DeferredDone = defineSignal({
  name: "segno.deferred",
  version: 1,
  schema: obj({ exit: str() }),
});

/** Step and deferred values are already encoded by their own schemas, so this codec only handles the Exit around them. */
const ExitJson = Schema.fromJsonString(
  Schema.toCodecJson(Schema.Exit(Schema.Any, Schema.Any, Schema.Defect())),
);
const encodeExit = Schema.encodeUnknownSync(ExitJson);
const decodeExit = Schema.decodeUnknownSync(ExitJson);

const AGENT_PREFIX = "agent/";
const signalKey = (deferred: string) =>
  deferred.startsWith(AGENT_PREFIX)
    ? SubmissionSettled.key(deferred)
    : DeferredDone.key(deferred);

export class AgentFailed extends Schema.TaggedError<AgentFailed>()(
  "AgentFailed",
  { reason: Schema.String },
) {}

/** Asks an agent and suspends the run until it answers. */
export class Agents extends Context.Service<
  Agents,
  {
    readonly ask: (request: {
      /** Unique in the run. */
      readonly name: string;
      /** Requests with the same conversation continue it. */
      readonly conversation: string;
      readonly agent: AgentChange;
      readonly prompt: string;
    }) => Effect.Effect<
      string,
      AgentFailed,
      WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance
    >;
  }
>()("segno/Agents") {}

export function makeDurableEngine() {
  const workflows = new Map<
    string,
    {
      readonly workflow: Workflow.Any;
      readonly execute: (
        payload: object,
        executionId: string,
      ) => Effect.Effect<
        unknown,
        unknown,
        WorkflowEngine.WorkflowInstance | WorkflowEngine.WorkflowEngine
      >;
    }
  >();
  const invocations = new Map<string, Invocation>();

  const invocationOf = (executionId: string): Invocation => {
    const invocation = invocations.get(executionId);
    if (invocation === undefined)
      throw new Error(`Run ${executionId} is not active in this worker`);
    return invocation;
  };
  const currentInvocation = Effect.map(
    WorkflowEngine.WorkflowInstance,
    (instance) => invocationOf(instance.executionId),
  );
  const unsupported = (operation: string) => () =>
    Effect.die(new Error(`${operation} is not supported by the spike`));

  const engine = WorkflowEngine.makeUnsafe({
    register: (workflow, execute) =>
      Effect.sync(
        () => void workflows.set(workflow._tag, { workflow, execute }),
      ),

    activityExecute: Effect.fnUntraced(function* (
      activity: Activity.Any,
      attempt: number,
    ) {
      const instance = yield* WorkflowEngine.WorkflowInstance;
      const { runtime, context, cancelling } = invocationOf(
        instance.executionId,
      );
      const key = `step/${activity.name}/${attempt}`;
      const saved = yield* Effect.promise(() =>
        runtime.memo<string>(key, context),
      );
      if (saved !== undefined)
        return new Workflow.Complete({ exit: decodeExit(saved) });
      // Finalizers run with `interrupted` set, and they can start new steps.
      if (cancelling && !instance.interrupted)
        return new Workflow.Suspended({});

      const stepInstance = WorkflowEngine.WorkflowInstance.initial(
        instance.workflow,
        instance.executionId,
      );
      stepInstance.interrupted = instance.interrupted;
      const result = yield* activity.executeEncoded.pipe(
        Workflow.intoResult,
        Effect.provideService(WorkflowEngine.WorkflowInstance, stepInstance),
      );
      if (result._tag === "Suspended") return result;
      const winner = yield* Effect.promise(() =>
        runtime.memo<string>(key, encodeExit(result.exit), context),
      );
      return new Workflow.Complete({ exit: decodeExit(winner) });
    }),

    deferredResult: Effect.fnUntraced(function* (
      deferred: DurableDeferred.Any,
    ) {
      const invocation = yield* currentInvocation;
      const exit = yield* Effect.promise(() =>
        readDeferred(invocation, deferred.name),
      );
      if (exit === undefined) return Option.none();
      invocation.resolved.add(deferred.name);
      return Option.some(exit);
    }),

    // Runs inside the workflow, for example for `DurableDeferred.into`. The server uses `completeDeferred`.
    deferredDone: ({ executionId, deferredName, exit }) =>
      Effect.promise(async () => {
        const { runtime, context } = invocationOf(executionId);
        await runtime.commit(async (tx) => {
          await tx.signal(runtime.taskId, DeferredDone, deferredName, {
            exit: encodeExit(exit),
          });
          return undefined;
        }, context);
      }),

    // A child task keeps the time. If the run itself slept until then, pi-durable would expire its other signals.
    scheduleClock: (_workflow, { executionId, clock }) =>
      Effect.promise(async () => {
        const { runtime, context } = invocationOf(executionId);
        const deferred = clock.deferred.name;
        if (
          (await runtime.readSignal(DeferredDone, deferred, context)) !==
          undefined
        )
          return;
        const clocks = await runtime.ownedTasks(context);
        if (
          clocks.some(
            (task) =>
              (task.input as { deferred?: string }).deferred === deferred,
          )
        )
          return;
        const until = runtime.now() + Duration.toMillis(clock.duration);
        await runtime.commit(async (tx) => {
          await tx.createTask(
            ClockTask,
            { runTaskId: runtime.taskId, deferred, until },
            { ownership: { kind: "task", taskId: runtime.taskId } },
          );
          return undefined;
        }, context);
      }),

    execute: unsupported("A child workflow"),
    poll: unsupported("poll"),
    interrupt: unsupported("interrupt"),
    interruptUnsafe: unsupported("interruptUnsafe"),
    resume: unsupported("resume"),
  });

  /** Runs the workflow from the start. Saved steps return their result. */
  async function replay(
    input: RunInput,
    runtime: Runtime,
    context: ChordContext,
    cancelling: boolean,
  ) {
    const entry = workflows.get(input.workflow);
    if (entry === undefined)
      throw new Error(`Workflow ${input.workflow} is not in this bundle`);
    const { workflow, execute } = entry;
    const instance = WorkflowEngine.WorkflowInstance.initial(
      workflow,
      input.executionId,
    );
    const invocation: Invocation = {
      runtime,
      context,
      cancelling,
      resolved: new Set(),
    };
    invocations.set(input.executionId, invocation);

    const payload = Schema.decodeUnknownSync(payloadCodec(workflow))(
      input.payload,
    ) as object;
    const program = execute(payload, input.executionId).pipe(
      Effect.onExit(() => {
        if (!cancelling || !instance.suspended) return Effect.void;
        // The replay reached the point where the run was cancelled. End it, so that its finalizers run.
        instance.interrupted = true;
        instance.suspended = false;
        return Effect.withFiber((fiber) =>
          Effect.interruptible(Fiber.interrupt(fiber)),
        );
      }),
      Workflow.intoResult,
      Effect.provideService(WorkflowEngine.WorkflowInstance, instance),
      Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
    );
    // The worker stops, or the run is cancelled: leave without finalizers. A later invocation continues the run.
    const abandon = () => {
      instance.abandoned = true;
    };
    runtime.signal.addEventListener("abort", abandon, { once: true });
    try {
      const result = await Effect.runPromise(
        program as Effect.Effect<Workflow.Result<unknown, unknown>>,
        { signal: runtime.signal },
      );
      return {
        result,
        workflow,
        waitsFor: [...instance.awaitedDeferreds.keys()].filter(
          (name) => !invocation.resolved.has(name),
        ),
      };
    } finally {
      runtime.signal.removeEventListener("abort", abandon);
      invocations.delete(input.executionId);
    }
  }

  const RunTask = defineTask<RunInput, RunCheckpoint, string, object>({
    name: "segno.run",
    version: 1,
    initial: () => ({ phase: "run", wakes: 0 }),
    phases: {
      run: async (task, runtime, context) => {
        const { result, workflow, waitsFor } = await replay(
          task.input,
          runtime,
          context,
          false,
        );
        if (result._tag === "Complete")
          return finish(runtime, context, outcomeOf(workflow, result.exit));
        if (waitsFor.length === 0)
          throw new Error("The workflow is suspended but waits for nothing");
        const checkpoint: RunCheckpoint = {
          phase: "run",
          wakes: task.state.checkpoint.wakes + 1,
        };
        await runtime.commit(
          () => ({
            status: "sleeping",
            signals: waitsFor.map(signalKey),
            checkpoint,
          }),
          context,
        );
      },
    },
    abort: async (task, runtime, context) => {
      const { result, workflow } = await replay(
        task.input,
        runtime,
        context,
        true,
      );
      if (result._tag === "Suspended")
        throw new Error("A finalizer of a cancelled run cannot wait");
      const cancelled =
        Exit.isFailure(result.exit) && Exit.hasInterrupts(result.exit);
      await finish(
        runtime,
        context,
        cancelled ? { status: "aborted" } : outcomeOf(workflow, result.exit),
      );
    },
  });

  const agents = Agents.of({
    ask: Effect.fnUntraced(function* ({ name, conversation, agent, prompt }) {
      const { runtime, context, cancelling } = yield* currentInvocation;
      const deferred = DurableDeferred.make(`${AGENT_PREFIX}${name}`, {
        success: Schema.String,
        error: AgentFailed,
      });
      if (!cancelling) {
        yield* Effect.promise(async () => {
          const id = await openConversation(
            runtime,
            context,
            conversation,
            agent,
          );
          const handle = await runtime.conversation(id, context);
          if (handle === undefined)
            throw new Error(`Conversation ${id} does not exist`);
          // The request ID makes a repeated submit return the first submission.
          await handle.submit(
            {
              type: "input",
              content: prompt,
              requestId: deferred.name,
              notify: { taskId: runtime.taskId, key: deferred.name },
            },
            context,
          );
        });
      }
      return yield* DurableDeferred.await(deferred);
    }),
  });

  return {
    tasks: [RunTask, ClockTask],
    layer: Layer.merge(
      Layer.succeed(WorkflowEngine.WorkflowEngine, engine),
      Layer.succeed(Agents, agents),
    ),
    /** Creates the task of the run, or returns the one that exists. A database holds one run for each storage. */
    start: async (
      harness: Harness,
      workflow: Workflow.Any,
      executionId: string,
      payload: unknown,
      context: ChordContext,
    ): Promise<TaskId<string>> => {
      const root = await harness.root(context);
      return root.commit(async (tx) => {
        const existing = (await tx.scanTasks({ kind: "segno.run" }, 1))
          .items[0];
        if (existing !== undefined) return existing.id as TaskId<string>;
        const input = {
          workflow: workflow._tag,
          executionId,
          payload: Schema.encodeUnknownSync(payloadCodec(workflow))(
            payload,
          ) as string,
        };
        return tx.createTask(RunTask, input, {
          ownership: { kind: "conversation" },
        });
      }, context);
    },
  };
}

/** Completes a deferred from outside the workflow, for example with an approval. */
export function completeDeferred<
  A extends Schema.Constraint,
  E extends Schema.Constraint,
>(
  harness: Harness,
  runTaskId: TaskId<string>,
  deferred: DurableDeferred.DurableDeferred<A, E>,
  exit: Exit.Exit<A["Type"], E["Type"]>,
  context: ChordContext,
) {
  const encoded = Schema.encodeUnknownSync(
    deferred.exitSchema as unknown as Schema.Codec<
      unknown,
      Exit.Exit<unknown, unknown>
    >,
  )(exit);
  return harness.signal(
    runTaskId,
    DeferredDone,
    deferred.name,
    { exit: encodeExit(encoded) },
    context,
  );
}

const ClockTask = defineTask<ClockInput, ClockCheckpoint, null, object>({
  name: "segno.clock",
  version: 1,
  initial: () => ({ phase: "sleep" }),
  phases: {
    sleep: (task, runtime, context) =>
      runtime.sleepUntil(task.input.until, { phase: "ring" }, context),
    ring: (task, runtime, context) =>
      runtime.commit(async (tx) => {
        await tx.signal(
          task.input.runTaskId,
          DeferredDone,
          task.input.deferred,
          { exit: encodeExit(Exit.succeed(null)) },
        );
        return {
          status: "terminal",
          outcome: { status: "completed", result: null },
        };
      }, context),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      context,
    ),
});

/** Ends the run. Clocks that lost a race are stopped first, because a task cannot end before the tasks that it owns. */
async function finish(
  runtime: Runtime,
  context: ChordContext,
  outcome: TaskOutcome<string>,
): Promise<void> {
  for (const clock of await runtime.ownedTasks(context))
    await runtime.abortOwned(clock.id, context);
  await runtime.commit(() => ({ status: "terminal", outcome }), context);
}

function outcomeOf(
  workflow: Workflow.Any,
  exit: Exit.Exit<unknown, unknown>,
): TaskOutcome<string> {
  const schema = Schema.fromJsonString(
    Schema.toCodecJson(
      Schema.Exit(
        workflow.successSchema,
        workflow.errorSchema,
        Schema.Defect(),
      ),
    ),
  ) as unknown as Schema.Codec<unknown, string>;
  const result = Schema.encodeUnknownSync(schema)(exit);
  return Exit.isSuccess(exit)
    ? { status: "completed", result }
    : { status: "failed", error: { message: "The workflow failed" }, result };
}

const payloadCodec = (workflow: Workflow.Any) =>
  Schema.fromJsonString(
    Schema.toCodecJson(workflow.payloadSchema),
  ) as unknown as Schema.Codec<unknown, string>;

async function readDeferred(
  { runtime, context }: Invocation,
  name: string,
): Promise<Exit.Exit<unknown, unknown> | undefined> {
  if (!name.startsWith(AGENT_PREFIX)) {
    const state = await runtime.readSignal(DeferredDone, name, context);
    return state?.kind === "value" ? decodeExit(state.value.exit) : undefined;
  }
  const state = await runtime.readSignal(SubmissionSettled, name, context);
  if (state?.kind !== "value") return undefined;
  const settled = state.value;
  if (settled.type !== "input" || settled.status !== "done") {
    return Exit.fail({
      _tag: "AgentFailed",
      reason: settled.status === "unanswered" ? settled.reason : "not an input",
    });
  }
  let text = "";
  await runtime.commit(async (tx) => {
    const answer = await tx.entry(AssistantEntry, settled.answer);
    const message = answer?.model?.[0];
    if (message?.role === "assistant")
      text = message.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("");
    return undefined;
  }, context);
  return Exit.succeed(text);
}

/** A stop between the commit and the memo leaves an empty conversation behind. Nothing uses it. */
async function openConversation(
  runtime: Runtime,
  context: ChordContext,
  name: string,
  agent: AgentChange,
): Promise<ConversationId> {
  const key = `conversation/${name}`;
  const saved = await runtime.memo<ConversationId>(key, context);
  if (saved !== undefined) return saved;
  let created: ConversationId | undefined;
  await runtime.commit(async (tx) => {
    created = (
      await tx.createConversation({
        ownership: { kind: "task", taskId: runtime.taskId },
      })
    ).id;
    await configure(tx, created, agent);
    return undefined;
  }, context);
  return runtime.memo<ConversationId>(key, created!, context);
}
