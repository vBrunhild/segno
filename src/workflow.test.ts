import { expect, test } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { Activity, Workflow, WorkflowEngine } from "effect/workflow";
import type { RunEvents } from "./run-events.ts";
import { ProcessWorker, ProcessWorkerId } from "./process-worker-service.ts";
import { makeFakeRunEvents } from "./testing/run-events.ts";
import { defineWorkflow, isApprovalName, step } from "./workflow.ts";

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

const fakeProcessWorker = Layer.succeed(ProcessWorker, {
  id: ProcessWorkerId.make("worker-1"),
  stop: Effect.die("The worker stopped"),
  work: (effect) => effect,
});

const Run = Workflow.make("Run", {
  payload: { id: Schema.String },
  error: Schema.String,
  idempotencyKey: ({ id }) => id,
});

type Body = Effect.Effect<
  void,
  string,
  | ProcessWorker
  | RunEvents
  | WorkflowEngine.WorkflowEngine
  | WorkflowEngine.WorkflowInstance
>;

const run = (body: Body) =>
  Effect.runPromise(
    Run.execute({ id: "run-1" }).pipe(
      Effect.provide(
        Run.toLayer(() => body).pipe(
          Layer.provide(makeFakeRunEvents().layer),
          Layer.provide(fakeProcessWorker),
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

const review = {
  name: "Review",
  description: "Reviews a file",
  input: Schema.Struct({ file: Schema.String, round: Schema.Finite }),
  output: Schema.Finite,
  sameWork: ({ file }: { readonly file: string }) => file,
};

test("the work key comes from the valid input", async () => {
  const { workKey } = defineWorkflow({
    ...review,
    run: ({ round }) => Effect.succeed(round),
  });

  expect(await Effect.runPromise(workKey({ file: "a.ts", round: 1 }))).toBe(
    "a.ts",
  );

  const error = await Effect.runPromise(
    Effect.flip(workKey({ file: "a.ts", round: "one" })),
  );
  expect(error).toMatchObject({ _tag: "InvalidInput", workflow: "Review" });
  expect(error.reason).toContain("round");
});

test("the caller gives the full name", () => {
  const defined = defineWorkflow({ ...review, run: () => Effect.succeed(1) });

  expect(defined.name).toBe("Review");
  expect(defined.runnable("tests/Review").name).toBe("tests/Review");
});

test("a cost limit of 0 is refused", () => {
  expect(() =>
    defineWorkflow({
      ...review,
      costLimit: 0,
      run: () => Effect.succeed(1),
    }),
  ).toThrow();
});

test("the types of run come from the schemas", () => {
  defineWorkflow({ ...review, output: Schema.Void, run: () => Effect.void });
  defineWorkflow({
    ...review,
    errors: Schema.String,
    run: () => Effect.fail("busy"),
  });

  // @ts-expect-error The input has no field "path".
  defineWorkflow({ ...review, run: ({ path }) => Effect.succeed(path) });

  // @ts-expect-error The output is a number.
  defineWorkflow({ ...review, run: ({ file }) => Effect.succeed(file) });

  // @ts-expect-error The error is not declared.
  // @effect-diagnostics-next-line missingEffectError:off
  defineWorkflow({ ...review, run: () => Effect.fail("busy") });
});
