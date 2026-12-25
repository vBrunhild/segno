/** The workflow of the paid test with a real model and a real VM, see check.ts. */
import { Schema } from "effect";
import { Workflow } from "effect/workflow";
import { AskError } from "../../agent/agent.ts";

/** Its agent works twice on a script. The VM stops once between the two. */
export const RepairScript = Workflow.make("RepairScript", {
  payload: { log: Schema.String, model: Schema.String },
  success: Schema.Struct({
    repaired: Schema.String,
    extended: Schema.String,
    /** What the script prints for input that the agent never saw. */
    proof: Schema.String,
  }),
  error: AskError,
  idempotencyKey: ({ log }) => log,
});
