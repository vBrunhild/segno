/** Makes the widgets that a workflow shows with `showWidget`. */
import type { DateTime } from "effect";
import type { Widget, WidgetCell } from "./api.ts";
import type { ChildRun } from "./child-runs.ts";

const LONGEST_TEXT = 300;
const MOST_ROWS = 100;

/** The text can come from an agent, and a long one must not stop the run. */
const shorten = (text: string) =>
  text.length <= LONGEST_TEXT ? text : `${text.slice(0, LONGEST_TEXT - 1)}…`;

export const counts = (
  items: ReadonlyArray<{
    readonly label: string;
    readonly value: number;

    /** `attention` if a person must do something about it. */
    readonly tone?: "attention";
  }>,
): Widget => ({
  _tag: "Counts",
  items: items.map(({ label, value, tone }) => ({
    label: shorten(label),
    value,
    needsAttention: tone === "attention",
  })),
});

export const progress = (options: {
  readonly label: string;
  readonly value: number;
  readonly limit: number;
  readonly unit?: "count" | "dollars";
}): Widget => {
  const { label, value, limit, unit = "count" } = options;

  return { _tag: "Progress", label: shorten(label), value, limit, unit };
};

export const dollars = (amount: number): WidgetCell => ({
  _tag: "Dollars",
  amount,
});

/** Take the time from a step, because the code of a workflow runs again after a wait. */
export const time = (at: DateTime.Utc): WidgetCell => ({ _tag: "Time", at });

/** A link to the page of a child run. */
export const run = (child: ChildRun): WidgetCell => ({
  _tag: "Run",
  name: child,
});

function cellOf(value: string | number | WidgetCell): WidgetCell {
  if (typeof value === "string") return { _tag: "Text", text: shorten(value) };
  if (typeof value === "number") return { _tag: "Number", value };

  return value;
}

/** Shows the first `MOST_ROWS` rows. Throws if a row does not fit the columns. */
export const table = (options: {
  readonly columns: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<string | number | WidgetCell>>;
}): Widget => {
  const { columns, rows } = options;
  if (rows.some((row) => row.length !== columns.length))
    throw new Error(`Each row needs ${columns.length} cells`);

  return {
    _tag: "Table",
    columns: columns.map((column) => shorten(column)),
    rows: rows
      .slice(0, MOST_ROWS)
      .map((row) => row.map((cell) => cellOf(cell))),
    hiddenRows: Math.max(0, rows.length - MOST_ROWS),
  };
};
