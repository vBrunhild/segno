/** Free. Reads a file of results, replays the runs that failed, and prints Markdown tables: bun report.ts <file> */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Result } from "./bench.ts";
import { runCommand } from "./shells.ts";
import { tasks } from "./tasks.ts";

const [file] = process.argv.slice(2);
if (file === undefined) throw new Error("Usage: bun report.ts <file>");

/** The count that the agent must give after it changed files. */
const COUNTS: Record<string, string> = {
  "rename-files": "18",
  "edit-json": "4",
  "rename-symbol": "15",
};
const RESAMPLES = 4000;
const METRICS = ["turns", "cost", "output", "wallMs"] as const;

const results: Result[] = readFileSync(file, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
const valid = results.filter(({ error }) => error === undefined);

/** Accepts a correct result with an answer in a different format, such as a sentence. */
async function isCorrect(result: Result) {
  if (result.success) return true;
  if (result.answer === undefined) return false;
  const task = tasks.find(({ name }) => name === result.task)!;
  const dir = mkdtempSync(join(tmpdir(), "bench-"));
  task.setup(dir);
  for (const { command } of result.log)
    await runCommand(result.shell, dir, command);

  const count = COUNTS[result.task];
  const correct =
    count === undefined
      ? task.check(dir, result.answer.replaceAll(/\.0\b/g, ""))
      : task.check(dir, count) && result.answer.match(/\d+/)?.[0] === count;
  rmSync(dir, { recursive: true });
  console.log(
    "- " +
      [
        result.model,
        result.shell,
        result.task,
        "run " + (result.run + 1),
        correct ? "only the format is wrong" : "wrong",
      ].join(", "),
  );

  return correct;
}

const mean = (values: number[]) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;
const table = (header: string[], rows: (string | number)[][]) =>
  console.log(
    "\n" +
      [header, header.map(() => "---"), ...rows]
        .map((row) => "| " + row.join(" | ") + " |")
        .join("\n"),
  );

/** The interval resamples whole tasks, because the runs of one task are alike. */
function ratio(
  own: Result[],
  base: Result[],
  metric: (typeof METRICS)[number],
) {
  const names = [...new Set(own.map(({ task }) => task))];
  const total = (list: Result[], name: string) =>
    list
      .filter(({ task }) => task === name)
      .reduce((sum, result) => sum + result[metric], 0);
  const sums = names.map((name) => ({
    own: total(own, name),
    base: total(base, name),
  }));
  const divide = (list: typeof sums) =>
    list.reduce((sum, item) => sum + item.own, 0) /
    list.reduce((sum, item) => sum + item.base, 0);
  const sorted = Array.from({ length: RESAMPLES }, () =>
    divide(sums.map(() => sums[Math.floor(Math.random() * sums.length)]!)),
  ).toSorted((a, b) => a - b);

  return (
    divide(sums).toFixed(2) +
    " (" +
    sorted[Math.floor(RESAMPLES * 0.025)]!.toFixed(2) +
    " to " +
    sorted[Math.floor(RESAMPLES * 0.975)]!.toFixed(2) +
    ")"
  );
}

console.log("Failed the strict check:\n");
const correct = new Set<Result>();
for (const result of valid) if (await isCorrect(result)) correct.add(result);

const models = [...new Set(valid.map(({ model }) => model))];
const shells = [...new Set(valid.map(({ shell }) => shell))].toSorted();
const columns = [
  [
    "Correct",
    (list: Result[]) =>
      list.filter((result) => correct.has(result)).length + "/" + list.length,
  ],
  [
    "Strict",
    (list: Result[]) =>
      list.filter(({ success }) => success).length + "/" + list.length,
  ],
  [
    "Turns",
    (list: Result[]) => mean(list.map(({ turns }) => turns)).toFixed(2),
  ],
  [
    "Commands",
    (list: Result[]) => mean(list.map(({ commands }) => commands)).toFixed(2),
  ],
  [
    "Failed commands",
    (list: Result[]) =>
      mean(list.map(({ failedCommands }) => failedCommands)).toFixed(2),
  ],
  [
    "Input tokens",
    (list: Result[]) =>
      mean(list.map((r) => r.input + r.cacheRead + r.cacheWrite)).toFixed(0),
  ],
  [
    "Output tokens",
    (list: Result[]) => mean(list.map(({ output }) => output)).toFixed(0),
  ],
  [
    "Tool output bytes",
    (list: Result[]) =>
      mean(list.map(({ outputBytes }) => outputBytes)).toFixed(0),
  ],
  [
    "Time s",
    (list: Result[]) =>
      (mean(list.map(({ wallMs }) => wallMs)) / 1000).toFixed(1),
  ],
  [
    "Shell time s",
    (list: Result[]) =>
      (mean(list.map(({ shellMs }) => shellMs)) / 1000).toFixed(2),
  ],
  ["Cost $", (list: Result[]) => mean(list.map(({ cost }) => cost)).toFixed(5)],
] as const;
const names = columns.map(([name]) => name);
const cells = (list: Result[]) => columns.map(([, cell]) => cell(list));

for (const model of models) {
  const own = (shell: string) =>
    valid.filter((result) => result.model === model && result.shell === shell);
  console.log("\n## " + model);
  table(
    ["Shell", ...names],
    shells.map((shell) => [shell, ...cells(own(shell))]),
  );
  if (shells.includes("bash"))
    table(
      ["Ratio to bash", ...METRICS],
      shells
        .filter((shell) => shell !== "bash")
        .map((shell) => [
          shell,
          ...METRICS.map((metric) => ratio(own(shell), own("bash"), metric)),
        ]),
    );
  table(
    ["Task", "Shell", ...names],
    tasks
      .flatMap(({ name }) =>
        shells.map(
          (shell) =>
            [
              name,
              shell,
              own(shell).filter(({ task }) => task === name),
            ] as const,
        ),
      )
      .filter(([, , list]) => list.length > 0)
      .map(([name, shell, list]) => [name, shell, ...cells(list)]),
  );
}
console.log(
  "\nTotal cost: $" + valid.reduce((sum, { cost }) => sum + cost, 0).toFixed(4),
);
