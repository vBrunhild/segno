import { Context, Schema } from "effect";

export const ProcessWorkerId = Schema.String.pipe(
  Schema.brand("ProcessWorkerId"),
);
export type ProcessWorkerId = typeof ProcessWorkerId.Type;

/** The process that runs the workflow now. A run gets a new one after a crash or a wait. */
export class ProcessWorker extends Context.Service<
  ProcessWorker,
  { readonly id: ProcessWorkerId }
>()("segno/process-worker-service/ProcessWorker") {}
