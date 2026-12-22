/** Runs one run until it ends or waits, then exits. The last line of output is a WorkerReport. */
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  Harness,
  type SettledTask,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { Exit, Layer, ManagedRuntime } from "effect";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { PostgresStorage, RunLocked } from "../postgres-storage/storage.ts";
import { completeDeferred, makeDurableEngine } from "./engine.ts";
import {
  AGENT_MODEL,
  Approval,
  ApproveInTime,
  FixIssue,
  ManySteps,
  Sleep,
  workflowsLayer,
} from "./workflows.ts";

export type WorkerOptions = {
  readonly socket: string;
  readonly runId: string;
  /** Holds the log and is the working directory of the agent. */
  readonly directory: string;
  readonly workflow: "FixIssue" | "ApproveInTime" | "ManySteps" | "Sleep";
  readonly action?: "approve" | "cancel";
  /** The agent runs this command before it answers. */
  readonly agentCommand?: string;
  /** Kills this process with SIGKILL before or after a commit. The first commit is 1. */
  readonly kill?: {
    readonly commit: number;
    readonly when: "before" | "after";
  };
  /** Kills this process with SIGKILL after it saved this step. */
  readonly killAfterStep?: string;
  /** How often a task can be cut off without a new state. The default of pi-durable is 5. */
  readonly restartLimit?: number;
};
export type WorkerReport = {
  readonly commits: number;
  readonly outcome: SettledTask<string>["state"]["outcome"] | "waiting";
  /** When a waiting run needs a worker again without a new signal. */
  readonly wakeAt?: number;
};
export const EXIT_LOCKED = 3;

const SHORT_WAIT_MS = 500;

async function openStorage(
  options: WorkerOptions,
  record: (event: string) => void,
) {
  const storage = await PostgresStorage.open(
    {
      adapter: "postgres",
      path: options.socket,
      username: "segno",
      database: "postgres",
    },
    options.runId,
  );
  let commits = 0;
  const saved = new Set<string>();
  const commit = storage.commit.bind(storage);
  const die = () => {
    process.kill(process.pid, "SIGKILL");
    return new Promise<never>(() => {});
  };
  storage.commit = async (batches, receive) => {
    const number = ++commits;
    if (options.kill?.commit === number && options.kill.when === "before")
      return die();
    const result = await commit(batches, receive);
    const steps = new Set(
      [...JSON.stringify(batches).matchAll(/"step\/([^/"]+)\/\d+"/g)].map(
        (match) => match[1],
      ),
    );
    for (const step of steps) {
      if (step === undefined || saved.has(step)) continue;
      saved.add(step);
      record(`saved ${step}`);
      if (step === options.killAfterStep) return die();
    }
    if (options.kill?.commit === number && options.kill.when === "after")
      return die();
    return result;
  };
  return { storage, commits: () => commits };
}

/** A model that answers the same way after every restart. */
function makeModels(
  agentCommand: string | undefined,
  record: (event: string) => void,
) {
  const faux = fauxProvider({
    provider: AGENT_MODEL.provider,
    api: "faux",
    models: [{ id: AGENT_MODEL.modelId }],
  });
  faux.setResponses(
    Array.from({ length: 50 }, () => (request) => {
      record("model request");
      const usedTool = request.messages.some(
        (message) => message.role === "toolResult",
      );
      return agentCommand === undefined || usedTool
        ? fauxAssistantMessage("fixed")
        : fauxAssistantMessage(
            fauxToolCall("bash", { command: agentCommand }),
            { stopReason: "toolUse" },
          );
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

async function main(options: WorkerOptions): Promise<WorkerReport> {
  const record = (event: string) =>
    appendFileSync(join(options.directory, "log"), `${event}\n`);
  const { storage, commits } = await openStorage(options, record);
  const engine = makeDurableEngine();
  const effects = ManagedRuntime.make(
    workflowsLayer(record).pipe(Layer.provideMerge(engine.layer)),
  );
  await effects.context();

  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(defineExtension({ name: "segno", tasks: engine.tasks }));
  const harness = await Harness.open(
    storage,
    {
      models: makeModels(options.agentCommand, record),
      registry,
      settings: {
        retry: { baseDelayMs: 10 },
        restartLimit: options.restartLimit,
      },
      env: () => new NodeExecutionEnv({ cwd: options.directory }),
    },
    context,
  );
  const workflow = { FixIssue, ApproveInTime, ManySteps, Sleep }[
    options.workflow
  ];
  const run = await engine.start(
    harness,
    workflow,
    options.runId,
    { issue: 1 },
    context,
  );
  if (options.action === "approve")
    await completeDeferred(
      harness,
      run,
      Approval,
      Exit.succeed("approved"),
      context,
    );
  if (options.action === "cancel") await harness.abortTask(run, context);

  let settled: SettledTask<string> | undefined;
  void harness.waitForTask(run, context).then(
    (task) => {
      settled = task;
    },
    () => {},
  );
  let wake = harness.wake();
  while (
    settled === undefined &&
    (wake.active ||
      (wake.at !== undefined && wake.at < Date.now() + SHORT_WAIT_MS))
  ) {
    await Bun.sleep(5);
    wake = harness.wake();
  }
  await Bun.sleep(0);
  await harness.close(context);
  await effects.dispose();
  return {
    commits: commits(),
    outcome: settled?.state.outcome ?? "waiting",
    wakeAt: wake.at,
  };
}

if (import.meta.main) {
  try {
    console.log(
      JSON.stringify(await main(JSON.parse(process.argv[2]!) as WorkerOptions)),
    );
    process.exit(0);
  } catch (error) {
    if (error instanceof RunLocked) process.exit(EXIT_LOCKED);
    throw error;
  }
}
