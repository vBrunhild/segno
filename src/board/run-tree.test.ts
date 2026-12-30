import { expect, test } from "bun:test";
import { groupRuns, type ListedRun, type RunNode } from "./run-tree.ts";

const HOUR = 3_600_000;

// Noon in the local time zone, because the groups are local days.
const NOW = new Date(2026, 11, 29, 12).getTime();

/** The list reads only these fields. */
const run = (options: {
  readonly id: string;
  readonly hoursAgo: number;
  readonly parentId?: string;
  readonly isActive?: boolean;
}) =>
  ({
    id: options.id,
    parentId: options.parentId ?? null,
    createdAt: new Date(NOW - options.hoursAgo * HOUR).toISOString(),
    endedAt: options.isActive === true ? null : new Date(NOW).toISOString(),
  }) as ListedRun;

const idsOf = ({ run: { id }, children }: RunNode): unknown =>
  children.length === 0 ? id : [id, children.map(idsOf)];

const group = (runs: ReadonlyArray<ListedRun>) =>
  groupRuns(runs, NOW).map(({ title, nodes }) => [title, nodes.map(idsOf)]);

test("the newest run is first in each day", () => {
  const runs = [
    run({ id: "old", hoursAgo: 50 }),
    run({ id: "morning", hoursAgo: 3 }),
    run({ id: "yesterday", hoursAgo: 24 }),
    run({ id: "noon", hoursAgo: 0 }),
  ];

  expect(group(runs)).toEqual([
    ["Today", ["noon", "morning"]],
    ["Yesterday", ["yesterday"]],
    ["Dec 27", ["old"]],
  ]);
});

test("a run with an active child is active", () => {
  const runs = [
    run({ id: "other", hoursAgo: 1 }),
    run({ id: "parent", hoursAgo: 30 }),
    run({ id: "first", hoursAgo: 29, parentId: "parent" }),
    run({ id: "second", hoursAgo: 2, parentId: "parent", isActive: true }),
  ];

  expect(group(runs)).toEqual([
    ["Active", [["parent", ["second", "first"]]]],
    ["Today", ["other"]],
  ]);
});

test("a child without its parent in the list is a run of its own", () => {
  expect(
    group([run({ id: "child", hoursAgo: 1, parentId: "deleted" })]),
  ).toEqual([["Today", ["child"]]]);
});
