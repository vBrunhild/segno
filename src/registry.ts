/** The workflows that a task can start, and the rules that choose one. */
import { Effect, Schema } from "effect";
import type { Workflow } from "effect/workflow";
import {
  type CostLimit,
  InvalidInput,
  NoRuleForKind,
  type Submission,
  UnknownWorkflow,
} from "./api.ts";

export type RegisteredWorkflow = {
  readonly name: string;
  readonly description: string;

  /** Undefined if the workflow uses the default limit of the server. */
  readonly costLimit: CostLimit | undefined;

  /** Validates the input and returns the key that identifies the work. */
  readonly workKey: (input: Schema.Json) => Effect.Effect<string, InvalidInput>;
};

export type Registry = {
  readonly resolve: (
    target: Submission["target"],
  ) => Effect.Effect<RegisteredWorkflow, NoRuleForKind | UnknownWorkflow>;
};

export function registerWorkflow<
  Fields extends Schema.Struct.Fields,
  Success extends Schema.Top,
  Error extends Schema.Top,
>(
  workflow: Workflow.Workflow<string, Schema.Struct<Fields>, Success, Error> & {
    readonly payloadSchema: { readonly DecodingServices: never };
  },
  description: string,
  options: { readonly costLimit?: CostLimit } = {},
): RegisteredWorkflow {
  const decode = Schema.decodeUnknownEffect(
    Schema.toCodecJson(workflow.payloadSchema),
  );

  return {
    name: workflow._tag,
    description,
    costLimit: options.costLimit,
    workKey: (input) =>
      decode(input).pipe(
        Effect.map((payload) => workflow.idempotencyKey(payload)),
        Effect.mapError(
          (error) =>
            new InvalidInput({
              workflow: workflow._tag,
              reason: error.message,
            }),
        ),
      ),
  };
}

/** Throws if two workflows have one name or a rule names a missing workflow. */
export function makeRegistry(options: {
  readonly workflows: ReadonlyArray<RegisteredWorkflow>;
  readonly rules: Readonly<Record<string, string>>;
}): Registry {
  const workflows = new Map<string, RegisteredWorkflow>();
  for (const workflow of options.workflows) {
    if (workflows.has(workflow.name))
      throw new Error(`Two workflows are named "${workflow.name}"`);

    workflows.set(workflow.name, workflow);
  }

  const rules = new Map(Object.entries(options.rules));
  for (const [kind, name] of rules) {
    if (!workflows.has(name))
      throw new Error(`The rule for "${kind}" names the missing "${name}"`);
  }

  return {
    resolve: ({ by, name }) => {
      const workflowName = by === "kind" ? rules.get(name) : name;
      if (workflowName === undefined)
        return Effect.fail(new NoRuleForKind({ kind: name }));

      const workflow = workflows.get(workflowName);
      if (workflow === undefined)
        return Effect.fail(new UnknownWorkflow({ workflow: workflowName }));

      return Effect.succeed(workflow);
    },
  };
}
