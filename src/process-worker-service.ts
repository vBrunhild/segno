import { Context, type Effect, Schema } from "effect";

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
