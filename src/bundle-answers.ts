/** What the server and a bundle say to each other. An old bundle must still understand it. */
import { Schema } from "effect";
import { CostLimit, WorkflowName } from "./api.ts";

export type BundleMode = "describe" | "work-key" | "run";

export const Description = Schema.Struct({
  name: WorkflowName,
  description: Schema.String,
});

export const Work = Schema.TaggedUnion({
  Accepted: {
    name: WorkflowName,
    workKey: Schema.String,
    costLimit: Schema.NullOr(CostLimit),
  },
  Refused: { name: WorkflowName, reason: Schema.String },
});
