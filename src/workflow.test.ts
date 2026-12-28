import { expect, test } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { Activity, Workflow, WorkflowEngine } from "effect/workflow";
import type { RunEvents } from "./run-events.ts";
import { makeFakeRunEvents } from "./testing/run-events.ts";
import { isApprovalName, step } from "./workflow.ts";

test.each([
  ["merge", true],
  ["open-pull-request 2.1", true],
  ["", false],
  ["merge\n", false],
  ["merge\nCost: $0.00", false],
  ["a".repeat(61), false],
])("the approval name %j is valid: %p", (name, isValid) => {
  expect(isApprovalName(name)).toBe(isValid);
});

const Run = Workflow.make("Run", {
  payload: { id: Schema.String },
  error: Schema.String,
  idempotencyKey: ({ id }) => id,
});

type Body = Effect.Effect<
  void,
  string,
  RunEvents | WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance
>;

const run = (body: Body) =>
  Effect.runPromise(
    Run.execute({ id: "run-1" }).pipe(
      Effect.provide(
        Run.toLayer(() => body).pipe(
          Layer.provide(makeFakeRunEvents().layer),
          Layer.provideMerge(WorkflowEngine.layerMemory),
        ),
      ),
    ),
  );

test("a second step with the same name fails the run", async () => {
  let runs = 0;
  const save = step({
    name: "save",
    execute: Effect.sync(() => {
      runs++;
    }),
  });

  await expect(run(Effect.andThen(save, save))).rejects.toThrow(
    'The workflow used the step "save" (attempt 1) twice',
  );
  expect(runs).toBe(1);
});

test("a retry of a step can use its name again", async () => {
  let runs = 0;
  const save = step({
    name: "save",
    error: Schema.String,
    execute: Effect.suspend(() =>
      ++runs < 3 ? Effect.fail("busy") : Effect.void,
    ),
  });

  await run(Activity.retry(save, { times: 2 }));
  expect(runs).toBe(3);
});
