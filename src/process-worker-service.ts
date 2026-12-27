import { Context, Effect, Schedule, Schema } from "effect";

export const ProcessWorkerId = Schema.String.pipe(
  Schema.brand("ProcessWorkerId"),
);
export type ProcessWorkerId = typeof ProcessWorkerId.Type;

/** The process that runs the workflow now. A run gets a new one after a crash or a wait. */
export class ProcessWorker extends Context.Service<
  ProcessWorker,
  {
    readonly id: ProcessWorkerId;

    /** Ends the process. The server counts a crash and starts another worker for the run. */
    readonly stop: Effect.Effect<never>;
  }
>()("segno/process-worker-service/ProcessWorker") {}

/**
 * For each use of the database that a run needs. It tries again for about a minute. Then the
 * worker stops, and a new worker continues from the saved steps.
 */
export const retryOrStop = <A, E, R>(useDatabase: Effect.Effect<A, E, R>) =>
  useDatabase.pipe(
    Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 120 }),
    Effect.catch((error) =>
      Effect.gen(function* () {
        const worker = yield* ProcessWorker;
        yield* Effect.logError("The database does not work", error);

        return yield* worker.stop;
      }),
    ),
  );
