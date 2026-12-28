/** The bundle of a workflow in `workflows.ts`. It imports the source, so a test needs no build. */
import { join } from "node:path";

const pathOf = (file: string) => JSON.stringify(join(import.meta.dir, file));

export const testBundle = (workflow: string) => `
  import { runBundle } from ${pathOf("../bundle-program.ts")};
  import { workflows } from ${pathOf("./workflows.ts")};

  const workflow = workflows.find(({ name }) => name === ${JSON.stringify(workflow)});
  runBundle(workflow, { repository: "tests" });
`;
