/** The program of a bundle. The first argument selects what it does. */
import { BunRuntime } from "@effect/platform-bun";
import { Cause, Effect, Predicate, Schema } from "effect";
import { WorkflowName } from "./api.ts";
import { type BundleMode, Description, Work } from "./bundle-answers.ts";
import { runProcessWorker } from "./process-worker.ts";
import type { DefinedWorkflow } from "./workflow.ts";

/** The workflow can also write to stdout, so the answer has its own last line. */
const answer = <A>(schema: Schema.Codec<A, unknown>, value: A) =>
  Schema.encodeEffect(Schema.fromJsonString(schema))(value).pipe(
    Effect.flatMap((json) =>
      Effect.promise(() => Bun.write(Bun.stdout, `\n${json}\n`)),
    ),
  );

const answerWork = Effect.fn("answerWork")(function* (
  workflow: DefinedWorkflow,
  name: WorkflowName,
) {
  const input = yield* Effect.promise(() => Bun.stdin.text()).pipe(
    Effect.flatMap((text) =>
      Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(text),
    ),
  );

  const work = yield* workflow.workKey(input).pipe(
    Effect.map((workKey) =>
      Work.cases.Accepted.make({
        name,
        workKey,
        costLimit: workflow.costLimit ?? null,
      }),
    ),
    Effect.catch(({ reason }) =>
      Effect.succeed(Work.cases.Refused.make({ name, reason })),
    ),
  );

  yield* answer(Work, work);
});

/** Something that the workflow left open must not keep the process alive. */
const runToExit = <E>(program: Effect.Effect<void, E>) =>
  program.pipe(
    Effect.andThen(Effect.sync(() => process.exit(0))),
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        console.error(Cause.pretty(cause));
        process.exit(1);
      }),
    ),
    BunRuntime.runMain,
  );

export function runBundle(
  /** The default export of `main.ts`, which nobody has checked yet. */
  workflow: unknown,
  options: { readonly repository: string } & Parameters<
    typeof runProcessWorker
  >[1],
): void {
  if (!isDefinedWorkflow(workflow)) {
    console.error(
      "The default export of main.ts must be the result of defineWorkflow",
    );
    process.exit(1);
  }

  const { repository, ...workerOptions } = options;
  const name = WorkflowName.make(`${repository}/${workflow.name}`);
  const { description } = workflow;

  const mode = process.argv[2] as BundleMode;
  switch (mode) {
    case "describe":
      return runToExit(answer(Description, { name, description }));

    case "work-key":
      return runToExit(answerWork(workflow, name));

    case "run":
      return runProcessWorker([{ ...workflow, name }], workerOptions);

    default:
      throw new Error(`Unknown mode "${String(mode satisfies never)}"`);
  }
}

const isDefinedWorkflow = (value: unknown): value is DefinedWorkflow =>
  Predicate.isTagged(value, "DefinedWorkflow");
