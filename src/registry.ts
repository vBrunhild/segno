/** The workflows that a task can start. */
import { Effect, Schema } from "effect";
import type { Workflow } from "effect/workflow";
import { type CostLimit, InvalidInput, UnknownWorkflow } from "./api.ts";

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
    name: string,
  ) => Effect.Effect<RegisteredWorkflow, UnknownWorkflow>;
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

/** Throws if two workflows have one name. */
export function makeRegistry(
  workflows: ReadonlyArray<RegisteredWorkflow>,
): Registry {
  const byName = new Map<string, RegisteredWorkflow>();
  for (const workflow of workflows) {
    if (byName.has(workflow.name))
      throw new Error(`Two workflows are named "${workflow.name}"`);

    byName.set(workflow.name, workflow);
  }

  return {
    resolve: (name) => {
      const workflow = byName.get(name);

      return workflow === undefined
        ? Effect.fail(new UnknownWorkflow({ workflow: name }))
        : Effect.succeed(workflow);
    },
  };
}
