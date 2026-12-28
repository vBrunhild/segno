/** Refuses a name that the workflow already used. The second use would get the result of the first. */
import { Effect } from "effect";
import { WorkflowEngine } from "effect/workflow";

/** Each replay of a workflow has a new instance, so it can use the same names again. */
const usedNames = new WeakMap<
  WorkflowEngine.WorkflowInstance["Service"],
  Set<string>
>();

/** The name includes what it names, for example `step "test"`. */
export const claimName = Effect.fn("claimName")(function* (name: string) {
  const instance = yield* WorkflowEngine.WorkflowInstance;
  const names = usedNames.get(instance) ?? new Set();
  usedNames.set(instance, names);

  if (names.has(name))
    return yield* Effect.die(
      new Error(
        `The workflow used the ${name} twice. Each name must be unique.`,
      ),
    );

  names.add(name);
});
