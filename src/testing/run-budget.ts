import { Effect, Layer } from "effect";
import { RunBudget } from "../agent/run-budget.ts";

export const unlimitedBudgetLayer = Layer.succeed(RunBudget, {
  allowsRequest: () => Effect.succeed(true),
  record: (_step, send) => send,
});
