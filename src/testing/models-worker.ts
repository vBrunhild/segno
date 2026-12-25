/** A worker program with the models of a real worker. */
import { Effect } from "effect";
import { Activity } from "effect/workflow";
import { Models } from "../agent/models.ts";
import { ProcessWorker } from "../process-worker-service.ts";
import { runProcessWorker } from "../process-worker.ts";
import { implementWorkflow } from "../workflow.ts";
import { ShowModel } from "./workflows.ts";

runProcessWorker([
  implementWorkflow(ShowModel, () =>
    Activity.make({
      name: "show-model",
      success: ShowModel.successSchema,
      execute: Effect.gen(function* () {
        const models = yield* Models;
        yield* models.languageModel({
          model: "model-a",
          thinking: "medium",
          promptCache: "short",
          sessionId: "show",
        });

        const { id } = yield* ProcessWorker;
        return { worker: id };
      }).pipe(Effect.orDie),
    }),
  ),
]);
