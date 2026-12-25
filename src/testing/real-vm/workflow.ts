/** The workflow of the test with the real `segno-vmd`, see nix/test. */
import { Schema } from "effect";
import { Workflow } from "effect/workflow";

/** Its first worker is killed while the VM runs, and later the VM stops by itself. */
export const SurviveStops = Workflow.make("SurviveStops", {
  payload: { log: Schema.String },
  success: Schema.Struct({
    afterWorkerStop: Schema.String,
    afterVmStop: Schema.String,
  }),
  idempotencyKey: ({ log }) => log,
});
