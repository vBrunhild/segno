/** Prints runs to the terminal. */
import { Console, Effect, Schema } from "effect";
import { Run, RunSummary } from "../api.ts";
import {
  formatApiKeys,
  formatCost,
  formatDollars,
  formatJson,
  formatWorkflow,
  runDuration,
  statusOf,
  waitsOf,
} from "../board/format.ts";

/** An agent can write escape sequences, and they could change what the terminal shows. */
const withoutControlCharacters = (text: string) =>
  text.replaceAll(/[^\P{Cc}\n\t]/gu, "");

const print = (text: string) => Console.log(withoutControlCharacters(text));

const formatTime = (time: string) => new Date(time).toLocaleString();

const encodeRun = Schema.encodeEffect(Run);
const encodeRuns = Schema.encodeEffect(Schema.Array(RunSummary));

const formatWaits = (run: typeof RunSummary.Encoded) =>
  waitsOf(run)
    .map(({ text }) => text)
    .join(", ");

export const printRun = Effect.fn("printRun")(function* (value: Run) {
  const run = yield* encodeRun(value).pipe(Effect.orDie);
  const waits = formatWaits(run);

  const facts = [
    ["Run", run.id],
    ["Workflow", formatWorkflow(run)],
    ["Status", statusOf(run)],
    ["Attempt", String(run.attempt)],
    ...(waits === "" ? [] : [["Waits for", waits]]),
    ["Cost", `${formatCost(run)} of ${formatDollars(run.costLimit)}`],
    ["API keys", formatApiKeys(run) || "default"],
    ["Started", formatTime(run.createdAt)],
    ["Duration", runDuration(run, Date.now())],
  ];
  const texts = [
    ["Input", formatJson(run.input)],
    ...(run.status === "succeeded" ? [["Result", formatJson(run.result)]] : []),
    ...(run.failure === null ? [] : [["Failure", run.failure]]),
  ];

  yield* print(
    [
      ...facts.map(
        ([name = "", text = ""]) => `${`${name}:`.padEnd(11)}${text}`,
      ),
      ...texts.map(([name = "", text = ""]) => `\n${name}:\n${text}`),
    ].join("\n"),
  );
});

export const printRuns = Effect.fn("printRuns")(function* (
  values: ReadonlyArray<RunSummary>,
) {
  const runs = yield* encodeRuns(values).pipe(Effect.orDie);

  const rows = [
    ["ID", "WORKFLOW", "STATUS", "COST", "STARTED", "WAITS FOR"],
    ...runs.map((run) => [
      run.id,
      formatWorkflow(run),
      statusOf(run),
      formatCost(run),
      formatTime(run.createdAt),
      formatWaits(run),
    ]),
  ];
  const widthOf = (column: number) =>
    Math.max(...rows.map((row) => (row[column] ?? "").length));

  yield* print(
    rows
      .map((row) =>
        row
          .map((text, column) => text.padEnd(widthOf(column)))
          .join("  ")
          .trimEnd(),
      )
      .join("\n"),
  );
});
