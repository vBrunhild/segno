import { expect, test } from "bun:test";
import { Schema } from "effect";
import { Widget } from "./api.ts";
import { counts, table } from "./widget.ts";

const encode = Schema.encodeSync(Widget);

test("a long table and a long text are cut", () => {
  const widget = table({
    columns: ["Reason"],
    rows: Array.from({ length: 140 }, () => ["x".repeat(5_000)]),
  });

  expect(encode(widget)).toMatchObject({ _tag: "Table", hiddenRows: 40 });
  expect(JSON.stringify(encode(widget)).length).toBeLessThan(40_000);
});

test("a row must fit the columns", () => {
  expect(() => table({ columns: ["Page"], rows: [["a", "b"]] })).toThrow(
    "Each row needs 1 cells",
  );
});

test("a number that JSON does not have is refused", () => {
  expect(() =>
    encode(counts([{ label: "Merged", value: Number.NaN }])),
  ).toThrow();
});
