/** Effect's workflow engine, set up so that one process works on one run. */
import { Layer, Option } from "effect";
import {
  ClusterWorkflowEngine,
  RunnerHealth,
  Runners,
  RunnerStorage,
  Sharding,
  ShardingConfig,
  SqlMessageStorage,
} from "effect/cluster";
import { Digest } from "effect/crypto";
import type { SqlClient } from "effect/sql";
import type { RunId } from "./api.ts";

/** Change the version if an Effect upgrade changes the tables. */
const TABLES = { prefix: "runs_v1" };
const MESSAGES = `${TABLES.prefix}_messages`;

/** Creates the tables for steps and signals. */
export const engineTablesLayer = SqlMessageStorage.layerMigrations(TABLES);

export const messageStorageLayer = SqlMessageStorage.layerStorage(TABLES);

/** Each run is its own shard group, so a worker reads only the messages of its run. */
export const shardGroupOfRun = (runId: string) => runId;

/**
 * Runner storage stays in memory, because its Postgres locks are numbered by position in the
 * list of one runner, so all runs would share a lock. The worker takes its own lock.
 */
const engineLayer = (
  runId: RunId,
  storage: typeof messageStorageLayer,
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

/** Works on the run. Tests replace the storage to stop a worker at a chosen write. */
export const processWorkerEngineLayer = (
  runId: RunId,
  storage: typeof messageStorageLayer = messageStorageLayer,
) => engineLayer(runId, storage, {});

/** Saves messages for the run without working on it. */
export const clientEngineLayer = (runId: RunId) =>
  engineLayer(runId, messageStorageLayer, { runnerAddress: Option.none() });

/** Runs with a message that a worker can handle now. Reads a private table of Effect. */
export const selectRunsWithWork = (sql: SqlClient.SqlClient) => sql`
  SELECT entity_id FROM ${sql(MESSAGES)}
  WHERE NOT processed
    AND (deliver_at IS NULL OR deliver_at <= extract(epoch FROM clock_timestamp()) * 1000)
`;

/** Grows with each saved step of the run. Reads a private table of Effect. */
export const selectSavedSteps = (sql: SqlClient.SqlClient, runId: RunId) => sql`
  SELECT count(*)::int FROM ${sql(MESSAGES)}
  WHERE entity_id = ${runId} AND tag = 'activity' AND processed
`;
