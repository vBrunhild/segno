import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { Workflow } from "effect/workflow";
import { makeRegistry, registerWorkflow } from "./registry.ts";

const fix = registerWorkflow(
  Workflow.make("Fix", {
    payload: { issue: Schema.Finite },
    idempotencyKey: ({ issue }) => String(issue),
  }),
  "Fixes an issue",
);

test("two workflows cannot have the same name", () => {
  expect(() => makeRegistry({ workflows: [fix, fix], rules: {} })).toThrow(
    'Two workflows are named "Fix"',
  );
});

test("a rule cannot name a missing workflow", () => {
  expect(() =>
    makeRegistry({ workflows: [fix], rules: { bug: "Missing" } }),
  ).toThrow('The rule for "bug" names the missing "Missing"');
});

test("a name that every object has is not a rule", async () => {
  const registry = makeRegistry({ workflows: [fix], rules: { bug: "Fix" } });
  const error = await Effect.runPromise(
    Effect.flip(registry.resolve({ by: "kind", name: "toString" })),
  );
  expect(error._tag).toBe("NoRuleForKind");
});
