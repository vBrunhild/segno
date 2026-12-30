/** Effect's workflow engine, set up so that one process works on one run. */
import { Effect, Layer, Option, Result } from "effect";
import {
  type ClusterError,
  ClusterWorkflowEngine,
  MessageStorage,
  RunnerHealth,
  Runners,
  RunnerStorage,
  Sharding,
  ShardingConfig,
  SqlMessageStorage,
} from "effect/cluster";
import { Digest } from "effect/crypto";
import { type SqlClient, SqlError, type Statement } from "effect/sql";
import { Workflow, WorkflowEngine } from "effect/workflow";
import type { RunId } from "./api.ts";
import { ProcessWorker, retryOrStop } from "./process-worker-service.ts";

/** Change the version if an Effect upgrade changes the tables. */
const TABLES = { prefix: "runs_v1" };
const MESSAGES = `${TABLES.prefix}_messages`;
const REPLIES = `${TABLES.prefix}_replies`;

/** Creates the tables for steps and signals. */
export const engineTablesLayer = SqlMessageStorage.layerMigrations(TABLES);

export const messageStorageLayer = SqlMessageStorage.layerStorage(TABLES);

/** Each run is its own shard group, so a worker reads only the messages of its run. */
export const shardGroupOfRun = (runId: string) => runId;

/**
 * Runner storage stays in memory, because its Postgres locks are numbered by position in the
 * list of one runner, so all runs would share a lock. The worker takes its own lock.
 */
const engineLayer = <E, R>(
  runId: RunId,
  storage: Layer.Layer<MessageStorage.MessageStorage, E, R>,
  role: Partial<ShardingConfig.ShardingConfig["Service"]>,
) =>
  ClusterWorkflowEngine.layer.pipe(
    Layer.provideMerge(Sharding.layer),
    Layer.provide(Runners.layerNoop),
    Layer.provide(storage),
    Layer.provide([RunnerStorage.layerMemory, RunnerHealth.layerNoop]),
    Layer.provide(
      ShardingConfig.layer({
        ...role,
        availableShardGroups: [shardGroupOfRun(runId)],
        assignedShardGroups: [shardGroupOfRun(runId)],
        shardsPerGroup: 1,
        entityMessagePollInterval: "50 millis",
        entityReplyPollInterval: "50 millis",
        refreshAssignmentsInterval: "50 millis",
      }),
    ),
    Layer.provide(Digest.layerWebCrypto),
  );

const isAlreadyReplied = ({ cause }: ClusterError.PersistenceError) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "UniqueViolation";

/** Effect tries for only about a second to save a result, and then the run never ends. */
const keepUnsavedReplies = (storage: typeof messageStorageLayer) =>
  Layer.effect(
    MessageStorage.MessageStorage,
    Effect.gen(function* () {
      const messages = yield* MessageStorage.MessageStorage;
      const worker = yield* ProcessWorker;

      return MessageStorage.MessageStorage.of({
        ...messages,
        saveReply: (reply) =>
          messages.saveReply(reply).pipe(
            Effect.catchTag("MalformedMessage", (error) => Effect.die(error)),
            Effect.map((persisted) => Result.succeed(persisted)),
            // Another try cannot succeed. After this error, Effect uses the reply that is already saved.
            Effect.catchIf(isAlreadyReplied, (error) =>
              Effect.succeed(Result.fail(error)),
            ),
            retryOrStop,
            Effect.provideService(ProcessWorker, worker),
            Effect.flatMap((saved) => Effect.fromResult(saved)),
          ),
      });
    }),
  ).pipe(Layer.provide(storage));

/** Works on the run. Tests replace the storage to stop a worker at a chosen write. */
export const processWorkerEngineLayer = (
  runId: RunId,
  storage: typeof messageStorageLayer,
) => engineLayer(runId, keepUnsavedReplies(storage), {});

/**
 * For a worker that starts after the cancel of its run. The engine can read the cancel only after
 * it started a step, for example the step that a stop interrupted. A suspended run applies it.
 */
export const suspendAtNewStepLayer = Layer.effect(
  WorkflowEngine.WorkflowEngine,
  Effect.gen(function* () {
    const engine = yield* WorkflowEngine.WorkflowEngine;

    return WorkflowEngine.WorkflowEngine.of({
      ...engine,
      activityExecute: Effect.fnUntraced(function* (activity, attempt) {
        const { interrupted } = yield* WorkflowEngine.WorkflowInstance;
        // The cancel is applied, so this step belongs to the cleanup.
        if (interrupted)
          return yield* engine.activityExecute(activity, attempt);

        // The engine executes only an activity without a saved result.
        const suspending: typeof activity = Object.create(activity, {
          executeEncoded: {
            value: WorkflowEngine.WorkflowInstance.use((instance) =>
              Workflow.suspend(instance),
            ),
          },
        });

        return yield* engine.activityExecute(suspending, attempt);
      }),
    });
  }),
);

/** Saves messages for the run without working on it. */
export const clientEngineLayer = (runId: RunId) =>
  engineLayer(runId, messageStorageLayer, { runnerAddress: Option.none() });

/** Runs with a message that a worker can handle now. Reads a private table of Effect. */
export const selectRunsWithWork = (sql: SqlClient.SqlClient) => sql`
  SELECT entity_id FROM ${sql(MESSAGES)}
  WHERE NOT processed
    AND (deliver_at IS NULL OR deliver_at <= extract(epoch FROM clock_timestamp()) * 1000)
`;

/** When the next `DurableClock` of the run ends. Reads a private table of Effect. */
export const selectNextTimer = (
  sql: SqlClient.SqlClient,
  runId: Statement.Fragment,
) => sql`
  SELECT to_timestamp(min(deliver_at) / 1000.0) FROM ${sql(MESSAGES)}
  WHERE entity_id = ${runId} AND NOT processed
`;

/** Grows with each saved step of the run. Reads a private table of Effect. */
export const selectSavedSteps = (sql: SqlClient.SqlClient, runId: RunId) => sql`
  SELECT count(*)::int FROM ${sql(MESSAGES)}
  WHERE entity_id = ${runId} AND tag = 'activity' AND processed
`;

/**
 * The steps with a reply whose name starts with the prefix, oldest first. Reads private tables of
 * Effect. A reply stays text, because Postgres cannot read JSON with a NUL character.
 */
export const selectStepReplies = (
  sql: SqlClient.SqlClient,
  run: { readonly id: RunId; readonly workflow: string },
  prefix: string,
) => sql`
  SELECT message.payload::json->>'name' AS name, reply.payload AS reply
  FROM ${sql(MESSAGES)} AS message
  JOIN ${sql(REPLIES)} AS reply ON reply.request_id = message.request_id
  WHERE message.entity_type = ${`Workflow/${run.workflow}`}
    AND message.entity_id = ${run.id}
    AND message.tag = 'activity'
    AND starts_with(message.payload::json->>'name', ${prefix})
  ORDER BY reply.id
`;
