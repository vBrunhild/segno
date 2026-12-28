/** Programs that work like a bundle. They import the source, so a test needs no build. */
import { join } from "node:path";

const importOf = (name: string, file: string) =>
  `import { ${name} } from ${JSON.stringify(join(import.meta.dir, file))};`;

/** The bundle of a workflow in `workflows.ts`. */
export const testBundle = (workflow: string, builtWith = Bun.version) => `
  ${importOf("runTestWorkflow", "process-worker.ts")}
  runTestWorkflow(${JSON.stringify(workflow)}, ${JSON.stringify(builtWith)});
`;

/** The bundle of a workflow from its source code. */
export const bundleOf = (definition: string) => `
  import { Effect, Schema } from ${JSON.stringify(Bun.resolveSync("effect", import.meta.dir))};
  ${importOf("defineWorkflow", "../index.ts")}
  ${importOf("runBundle", "../bundle-program.ts")}
  runBundle(defineWorkflow(${definition}), { repository: "tests" });
`;
