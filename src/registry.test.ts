import { expect, test } from "bun:test";
import { Schema } from "effect";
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
  expect(() => makeRegistry([fix, fix])).toThrow(
    'Two workflows are named "Fix"',
  );
});
