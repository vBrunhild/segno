/** Costs nothing: runs the hand-written solutions and measures size and time. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand, type Shell } from "./shells.ts";
import { tasks } from "./tasks.ts";

const RUNS = 10;
const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;

const rows = [];
for (const task of tasks) {
  const row: Record<string, unknown> = { task: task.name };
  for (const shell of ["bash", "nu"] as const) {
    const times: number[] = [];
    let ok = true;
    for (let i = 0; i < RUNS; i++) {
      const dir = mkdtempSync(join(tmpdir(), "bench-"));
      task.setup(dir);
      const command = task.reference[shell];
      const result = await runCommand(shell, dir, command);
      times.push(result.milliseconds);
      if (!task.check(dir, result.output)) {
        ok = false;
        if (i === 0) console.log(task.name, shell, result);
      }
      rmSync(dir, { recursive: true });
    }
    row[shell + " ok"] = ok;
    row[shell + " ms"] = Math.round(median(times));
    row[shell + " chars"] = task.reference[shell].length;
  }
  rows.push(row);
}
console.table(rows);

const dir = mkdtempSync(join(tmpdir(), "bench-"));
tasks.find(({ name }) => name === "count-lines")!.setup(dir);
for (const { name, setup } of tasks)
  if (["sum-csv", "edit-json", "join-data"].includes(name)) setup(dir);
const same: [string, Partial<Record<Shell, string>>][] = [
  ["start only", { bash: "true", nu: "null", "nu-tuned": "null" }],
  [
    "list directory",
    {
      bash: "ls -la src/api",
      nu: "ls -a src/api",
      "nu-tuned": "ls -a src/api",
    },
  ],
  [
    "show CSV, 20 rows",
    {
      bash: "head -21 sales.csv",
      nu: "open sales.csv | first 20",
      "nu-tuned": "open sales.csv | first 20",
    },
  ],
  [
    "show JSON file",
    {
      bash: "cat packages/p0/package.json",
      nu: "open packages/p0/package.json",
      "nu-tuned": "open packages/p0/package.json",
    },
  ],
  [
    "search text",
    {
      bash: "grep -rn getUser src/api",
      nu: "rg -n getUser src/api",
      "nu-tuned": "rg -n getUser src/api",
    },
  ],
  [
    "missing file",
    { bash: "cat nope", nu: "open nope", "nu-tuned": "open nope" },
  ],
  ["syntax error", { bash: "echo (", nu: "echo (", "nu-tuned": "echo (" }],
];
const sizes = [];
for (const [action, commands] of same) {
  const row: Record<string, unknown> = { action };
  for (const [shell, command] of Object.entries(commands)) {
    const { output, milliseconds } = await runCommand(
      shell as Shell,
      dir,
      command,
    );
    row[shell + " out bytes"] = Buffer.byteLength(output);
    if (action === "start only") row[shell + " ms"] = Math.round(milliseconds);
  }
  sizes.push(row);
}
console.table(sizes);
rmSync(dir, { recursive: true });
