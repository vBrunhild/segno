/** The module `segno`, which workflow repositories import. */
// The file declares a module and is not one, so an import does not work.
// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./markdown.d.ts" />
export * as Agent from "./agent/agent.ts";
export {
  type ChildOutcome,
  type ChildRun,
  startRun,
  waitForAnyRun,
} from "./child-runs.ts";
/** For a workflow that tests its steps without a paid model. */
export { fakeReply, makeFakeModels } from "./agent/fake-models.ts";
export { isDrainRequested } from "./drain.ts";
export { showWidget } from "./show-widget.ts";
export { RunVms } from "./vm/run-vms.ts";
export * as Widget from "./widget.ts";
export { defineWorkflow, step, waitForApproval } from "./workflow.ts";
