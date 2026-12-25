/** Deletes the disks of VMs whose run ended. */
import { Effect, Layer, Schedule, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { RunId } from "../api.ts";
import { vmIdOf } from "../vm/run-vms.ts";
import { deleteVm } from "../vm/vmd.ts";

/** The user can inspect the disks of a run that did not succeed. */
const RETENTION = "7 days";

const decodeVms = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ runId: RunId, name: Schema.String })),
);

export const deleteUnusedDisks = Effect.fn("deleteUnusedDisks")(function* (
  socket: string,
) {
  const sql = yield* SqlClient.SqlClient;

  const vms = yield* sql`
    SELECT run_id AS "runId", name
    FROM virtual_machines JOIN runs ON runs.id = run_id
    WHERE status = 'succeeded'
      OR (status IN ('failed', 'cancelled') AND ended_at < now() - ${RETENTION}::interval)
  `.pipe(Effect.flatMap((rows) => decodeVms(rows)));

  for (const { runId, name } of vms) {
    // The row goes last, so a crash between the two only repeats the delete.
    yield* deleteVm({ socket, vm: vmIdOf(runId, name) }).pipe(
      Effect.andThen(
        sql`DELETE FROM virtual_machines WHERE run_id = ${runId} AND name = ${name}`,
      ),
      Effect.catch((error) =>
        Effect.logError("Cannot delete the disks of a VM", error).pipe(
          Effect.annotateLogs({ runId, name }),
        ),
      ),
    );
  }
});

export const vmCleanupLayer = (socket: string) =>
  Layer.effectDiscard(
    deleteUnusedDisks(socket).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Cannot look for disks to delete", cause),
      ),
      Effect.repeat(Schedule.spaced("1 minute")),
      Effect.forkScoped,
    ),
  );
