/** Spike 2: one workflow whose step asks a pi-durable agent that uses real tools. The model is fake. */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  AssistantEntry,
  createRegistry,
  Harness,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { Effect, Layer, Schema } from "effect";
import { Activity, Workflow, WorkflowEngine } from "effect/workflow";

const [databasePath, workspacePath] = process.argv.slice(2);
if (!databasePath || !workspacePath)
  throw new Error("usage: entry <database> <workspace>");

async function askAgent(
  prompt: string,
  database: string,
  workspace: string,
): Promise<string> {
  const context = BACKGROUND_CONTEXT;
  const faux = fauxProvider();
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("write", { path: "note.txt", content: "from the agent" }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(fauxToolCall("bash", { command: "cat note.txt" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("done"),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  models.setProvider(anthropicProvider());

  const registry = createRegistry();
  registry.install(CodingTools);
  const harness = await Harness.open(
    await openNodeSqliteStorage(database),
    { models, registry, env: () => new NodeExecutionEnv({ cwd: workspace }) },
    context,
  );
  try {
    const model = faux.getModel();
    const root = await harness.root(context, {
      agent: { model: { provider: model.provider, modelId: model.id } },
    });
    const submission = await root.submit(
      { type: "input", content: prompt },
      context,
    );
    const settled = await submission.wait(context);
    if (settled.status !== "done" || settled.type !== "input")
      throw new Error(`agent did not answer: ${JSON.stringify(settled)}`);
    const answer = await root.commit(
      (tx) => tx.entry(AssistantEntry, settled.answer),
      context,
    );
    return JSON.stringify(answer?.model?.[0]);
  } finally {
    await harness.close(context);
  }
}

const WriteNote = Workflow.make("WriteNote", {
  payload: { prompt: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ prompt }) => prompt,
});

const WriteNoteLive = WriteNote.toLayer(
  Effect.fn(function* ({ prompt }) {
    return yield* Activity.make({
      name: "ask-agent",
      success: Schema.String,
      execute: Effect.promise(() =>
        askAgent(prompt, databasePath, workspacePath),
      ),
    });
  }),
);

const answer = await Effect.runPromise(
  WriteNote.execute({ prompt: "write a note" }).pipe(
    Effect.provide(
      WriteNoteLive.pipe(Layer.provideMerge(WorkflowEngine.layerMemory)),
    ),
  ),
);
console.log(JSON.stringify({ answer }));
