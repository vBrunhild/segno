/** Effect's cluster workflow engine, set up so that one process works on one run. */
import { Effect, Layer, Option } from "effect";
import {
  ClusterWorkflowEngine,
  MessageStorage,
  RunnerHealth,
  Runners,
  RunnerStorage,
  Sharding,
  ShardingConfig,
  SqlMessageStorage,
} from "effect/cluster";

/**
 * Called around every write of run state. Writes can overlap, so each has its own number, from 1.
 * `saved` names the step whose result the write holds.
 */
export type WriteHook = (
  write: number,
  when: "before" | "after",
  saved: string | undefined,
) => Effect.Effect<void>;

const withWriteHook = (
  storage: MessageStorage.MessageStorage["Service"],
  hook: WriteHook,
): MessageStorage.MessageStorage["Service"] => {
  const stepNames = new Map<string, string>();
  let writes = 0;
  const around = <A, E, R>(write: Effect.Effect<A, E, R>, saved?: string) =>
    Effect.suspend(() => {
      const number = ++writes;
      return hook(number, "before", saved).pipe(
        Effect.andThen(write),
        Effect.tap(() => hook(number, "after", saved)),
      );
    });
  return {
    ...storage,
    saveRequest: (message) =>
      around(storage.saveRequest(message)).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            const { tag, payload, requestId } = message.envelope;
            if (tag !== "activity") return;
            const id =
              result._tag === "Duplicate" ? result.originalId : requestId;
            stepNames.set(String(id), (payload as { name: string }).name);
          }),
        ),
      ),
    saveEnvelope: (message) => around(storage.saveEnvelope(message)),
    saveReply: (reply) =>
      around(
        storage.saveReply(reply),
        stepNames.get(String(reply.reply.requestId)),
      ),
    clearReplies: (requestId, options) =>
      around(storage.clearReplies(requestId, options)),
  };
};

/**
 * The run ID is the shard group, so a worker reads only the messages of its own run.
 * Runner storage stays in memory: its Postgres locks are numbered by the position of a group
 * in the list of one runner, so all runs would share one lock. The worker takes its own lock.
 */
const layer = (runId: string, role: "worker" | "client", hook: WriteHook) =>
  ClusterWorkflowEngine.layer.pipe(
    Layer.provideMerge(Sharding.layer),
    Layer.provideMerge(Runners.layerNoop),
    Layer.provideMerge(
      Layer.effect(
        MessageStorage.MessageStorage,
        Effect.map(MessageStorage.MessageStorage, (storage) =>
          withWriteHook(storage, hook),
        ),
      ).pipe(Layer.provide(SqlMessageStorage.layer)),
    ),
    Layer.provide([RunnerStorage.layerMemory, RunnerHealth.layerNoop]),
    Layer.provide(
      ShardingConfig.layer({
        ...(role === "client" ? { runnerAddress: Option.none() } : {}),
        availableShardGroups: [runId],
        assignedShardGroups: [runId],
        shardsPerGroup: 1,
        entityMessagePollInterval: "50 millis",
        entityReplyPollInterval: "50 millis",
        refreshAssignmentsInterval: "50 millis",
      }),
    ),
  );

export const workerLayer = (runId: string, hook: WriteHook) =>
  layer(runId, "worker", hook);

/** Writes requests and signals for a run without working on it. The server would use this. */
export const clientLayer = (runId: string) =>
  layer(runId, "client", () => Effect.void);
