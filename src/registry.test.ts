import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { makeRegistry } from "./registry.ts";
import { defineWorkflow } from "./workflow.ts";

const fix = defineWorkflow({
  name: "Fix",
  description: "Fixes an issue",
  input: Schema.Struct({ issue: Schema.Finite }),
  output: Schema.Void,
  sameWork: ({ issue }) => String(issue),
  run: () => Effect.void,
});

test("two workflows cannot have the same name", () => {
  expect(() => makeRegistry([fix, fix])).toThrow(
    'Two workflows are named "Fix"',
  );
});
