/** The workflows that a task can start. */
import { Effect } from "effect";
import { UnknownWorkflow } from "./api.ts";
import type { DefinedWorkflow } from "./workflow.ts";

export type Registry = {
  readonly resolve: (
    name: string,
  ) => Effect.Effect<DefinedWorkflow, UnknownWorkflow>;
};

/** Throws if two workflows have one name. */
export function makeRegistry(
  workflows: ReadonlyArray<DefinedWorkflow>,
): Registry {
  const byName = new Map<string, DefinedWorkflow>();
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
