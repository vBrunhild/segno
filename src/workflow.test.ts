import { expect, test } from "bun:test";
import { isApprovalName } from "./workflow.ts";

test.each([
  ["merge", true],
  ["open-pull-request 2.1", true],
  ["", false],
  ["merge\n", false],
  ["merge\nCost: $0.00", false],
  ["a".repeat(61), false],
])("the approval name %j is valid: %p", (name, isValid) => {
  expect(isApprovalName(name)).toBe(isValid);
});
