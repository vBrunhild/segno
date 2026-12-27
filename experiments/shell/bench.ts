/**
 * Paid. Runs each task with each shell and a real model through Radius:
 * bun bench.ts --models gpt-6-luna --runs 3 --max-cost 2 [--shells bash,nu,nu-tuned] [--tasks a,b] [--url <fake server>]
 */
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runCommand, shells, type Shell } from "./shells.ts";
import { tasks, type Task } from "./tasks.ts";

const { values: options } = parseArgs({
  options: {
    models: { type: "string" },
    runs: { type: "string", default: "3" },
    "max-cost": { type: "string" },
    shells: { type: "string", default: Object.keys(shells).join(",") },
    tasks: { type: "string", default: tasks.map(({ name }) => name).join(",") },
    url: { type: "string", default: "https://radius.pi.dev/v1/messages" },
    out: {
      type: "string",
      default: join(
        import.meta.dir,
        "results",
        new Date().toISOString().replaceAll(":", "-") + ".jsonl",
      ),
    },
  },
});
if (options.models === undefined || options["max-cost"] === undefined)
  throw new Error("--models and --max-cost are required");
const maxCost = Number(options["max-cost"]);
if (!(maxCost > 0)) throw new Error("--max-cost must be a positive number");
const key = process.env["SEGNO_RADIUS_API_KEY"];
if (key === undefined) throw new Error("SEGNO_RADIUS_API_KEY is not set");

const MAX_TURNS = 15;
const PARALLEL = 4;
const SYSTEM =
  "You are an agent that works with commands in a directory. Do the task and nothing else.";
const NO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const toolsFor = (shell: Shell) => [
  {
    name: shells[shell].tool,
    description: shells[shell].description,
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "answer",
    description:
      "Ends your work and returns your result. A reply with only text does not end your work. Call this tool alone.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
  },
];

let spent = 0;

async function request(body: object) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(options.url!, {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180_000),
      });
      if (!response.ok)
        throw new Error(
          "Status " +
            response.status +
            ": " +
            (await response.text()).slice(0, 300),
        );

      const events = (await response.text())
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter((data) => data !== "" && data !== "[DONE]")
        .map((data) => JSON.parse(data));
      const failed = events.find(({ type }) => type === "error");
      if (failed !== undefined)
        throw new Error(failed.errorMessage ?? "Radius gave no reason");
      const done = events.find(({ type }) => type === "done");
      if (done === undefined) throw new Error("The reply has no last event");

      const content = events
        .filter(({ type }) =>
          ["text_end", "thinking_end", "toolcall_end"].includes(type),
        )
        .toSorted((a, b) => a.contentIndex - b.contentIndex)
        .map((event) => {
          if (event.type === "text_end")
            return {
              type: "text",
              text: event.content,
              textSignature: event.contentSignature,
            };
          if (event.type === "thinking_end")
            return {
              type: "thinking",
              thinking: event.content,
              thinkingSignature: event.contentSignature,
              redacted: event.redacted,
            };
          return { type: "toolCall", ...event.toolCall };
        });
      return { content, usage: done.usage, reason: done.reason };
    } catch (error) {
      if (attempt === 3) throw error;
      await Bun.sleep(2000 * attempt);
    }
  }
}

async function runTask({
  task,
  shell,
  model,
  run,
}: {
  task: Task;
  shell: Shell;
  model: string;
  run: number;
}) {
  const dir = mkdtempSync(join(tmpdir(), "bench-"));
  task.setup(dir);
  const tools = toolsFor(shell);
  const messages: object[] = [
    { role: "system", content: SYSTEM, toolsAdded: tools, timestamp: 0 },
    {
      role: "user",
      content: [{ type: "text", text: task.prompt }],
      timestamp: 0,
    },
  ];
  const sessionId = crypto.randomUUID();
  const total = {
    turns: 0,
    commands: 0,
    failedCommands: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    cost: 0,
    modelMs: 0,
    shellMs: 0,
    outputBytes: 0,
  };
  const commands: {
    command: string;
    exitCode: number | null;
    output: string;
  }[] = [];
  let answer: string | undefined;
  let error: string | undefined;

  const start = performance.now();
  try {
    while (answer === undefined && total.turns < MAX_TURNS) {
      const asked = performance.now();
      const { content, usage } = await request({
        model,
        context: { messages },
        options: { reasoning: "medium", cacheRetention: "short", sessionId },
      });
      total.modelMs += performance.now() - asked;
      total.turns++;
      total.input += usage.input;
      total.cacheRead += usage.cacheRead;
      total.cacheWrite += usage.cacheWrite;
      total.output += usage.output;
      total.cost += usage.cost.total;
      spent += usage.cost.total;

      const calls = content.filter(({ type }) => type === "toolCall");
      messages.push({
        role: "assistant",
        content,
        api: "pi-messages",
        provider: "radius",
        model,
        usage: NO_USAGE,
        stopReason: calls.length > 0 ? "toolUse" : "stop",
        timestamp: 0,
      });
      if (calls.length === 0)
        messages.push({
          role: "user",
          content: [
            {
              type: "text",
              text: "Continue. Call the tool answer to end your work.",
            },
          ],
          timestamp: 0,
        });

      for (const call of calls) {
        let text: string;
        let isError = false;
        const command = call.arguments?.command;
        if (
          call.name === "answer" &&
          calls.length === 1 &&
          typeof call.arguments?.text === "string"
        ) {
          answer = call.arguments.text;
          text = "Accepted.";
        } else if (
          call.name === shells[shell].tool &&
          typeof command === "string"
        ) {
          const { milliseconds, ...result } = await runCommand(
            shell,
            dir,
            command,
          );
          total.commands++;
          total.shellMs += milliseconds;
          total.outputBytes += Buffer.byteLength(result.output);
          if (result.exitCode !== 0) total.failedCommands++;
          commands.push({
            command,
            exitCode: result.exitCode,
            output: result.output.slice(0, 2000),
          });
          text = JSON.stringify(result);
        } else {
          text = "This call is not valid. Call answer alone.";
          isError = true;
        }
        messages.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text }],
          isError,
          timestamp: 0,
        });
      }
    }
  } catch (cause) {
    error = String(cause);
  }

  const wallMs = performance.now() - start;
  const success = answer !== undefined && task.check(dir, answer);
  rmSync(dir, { recursive: true, force: true });

  return {
    task: task.name,
    shell,
    model,
    run,
    success,
    answer,
    error,
    wallMs,
    ...total,
    log: commands,
  };
}

export type Result = Awaited<ReturnType<typeof runTask>>;

const pick = (list: string, known: readonly string[]) =>
  list.split(",").map((name) => {
    if (!known.includes(name)) throw new Error("Unknown name: " + name);
    return name;
  });
const chosenShells = pick(options.shells!, Object.keys(shells)) as Shell[];
const chosenTasks = pick(
  options.tasks!,
  tasks.map(({ name }) => name),
).map((name) => tasks.find((task) => task.name === name)!);

// The shells of one task run next to each other, so that a slow period of the provider affects all of them.
const queue = Array.from({ length: Number(options.runs) }, (_, run) =>
  options
    .models!.split(",")
    .flatMap((model) =>
      chosenTasks.flatMap((task) =>
        chosenShells.map((shell) => ({ task, shell, model, run })),
      ),
    ),
).flat();
const planned = queue.length;
const results: Result[] = [];

await Promise.all(
  Array.from({ length: PARALLEL }, async () => {
    while (spent < maxCost) {
      const next = queue.shift();
      if (next === undefined) return;
      const result = await runTask(next);
      results.push(result);
      appendFileSync(options.out!, JSON.stringify(result) + "\n");
    }
  }),
);

if (results.length < planned)
  console.log(
    "Stopped at the cost limit: " + results.length + " of " + planned + " runs",
  );
const mean = (values: number[]) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;
const summary = options.models.split(",").flatMap((model) =>
  chosenShells.map((shell) => {
    const all = results.filter(
      (result) => result.model === model && result.shell === shell,
    );
    const valid = all.filter(({ error }) => error === undefined);
    const average = (
      field:
        | "turns"
        | "commands"
        | "failedCommands"
        | "output"
        | "cost"
        | "wallMs"
        | "shellMs"
        | "outputBytes",
    ) => mean(valid.map((result) => result[field]));
    return {
      model,
      shell,
      runs: valid.length,
      errors: all.length - valid.length,
      "success %": Math.round(
        100 * mean(valid.map(({ success }) => Number(success))),
      ),
      turns: average("turns").toFixed(2),
      commands: average("commands").toFixed(2),
      "failed cmds": average("failedCommands").toFixed(2),
      "input tok": Math.round(
        mean(valid.map((r) => r.input + r.cacheRead + r.cacheWrite)),
      ),
      "output tok": Math.round(average("output")),
      "tool bytes": Math.round(average("outputBytes")),
      "wall s": (average("wallMs") / 1000).toFixed(1),
      "shell s": (average("shellMs") / 1000).toFixed(2),
      "cost $": average("cost").toFixed(5),
    };
  }),
);
console.table(summary);
console.log("Spent: $" + spent.toFixed(4));
