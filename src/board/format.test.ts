import { expect, test } from "bun:test";
import { formatResult } from "./format.ts";

test("a text of many lines keeps its lines", () => {
  expect(formatResult({ exitCode: 0, output: "a\nb\n" })).toBe(
    "exitCode: 0\noutput:\na\nb",
  );
});

test("other results are JSON", () => {
  expect(formatResult({ exitCode: 0, output: "a" })).toBe(
    '{\n  "exitCode": 0,\n  "output": "a"\n}',
  );
  expect(formatResult(["a\nb"])).toBe('[\n  "a\\nb"\n]');
  expect(formatResult(null)).toBe("null");
});
