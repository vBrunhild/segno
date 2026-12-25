/** The workflow of the test with the real `segno-vmd`, see nix/test. */
import { Schema } from "effect";
import { Workflow } from "effect/workflow";

/** Its first worker stops while the VM runs, and later the VM of the second one stops. */
export const SurviveStops = Workflow.make("SurviveStops", {
  payload: { log: Schema.String },
  success: Schema.Struct({
    afterWorkerStop: Schema.String,
    afterVmStop: Schema.String,
  }),
  idempotencyKey: ({ log }) => log,
});
