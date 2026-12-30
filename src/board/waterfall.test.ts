import { expect, test } from "bun:test";
import type { Activity, Work } from "./timeline.ts";
import { waterfallOf } from "./waterfall.ts";

const at = (second: number) => new Date(second * 1_000).toISOString();

const activity = (
  work: Work,
  start: number,
  end: number | null,
  more: Partial<Activity> = {},
): Activity => ({
  number: start,
  work,
  startedAt: at(start),
  endedAt: end === null ? null : at(end),
  state: end === null ? "running" : "done",
  cost: null,
  ...more,
});

const step = (name: string): Work => ({ type: "step", step: name });

const TURN = { agent: "worker", ask: "fix", turn: 1 };
const request = (turn = 1): Work => ({
  type: "request",
  model: "radius/model-a",
  ...TURN,
  turn,
});
const tool = (turn = 1, index = 0): Work => ({
  type: "tool",
  tool: "look",
  index,
  ...TURN,
  turn,
});

test("each step is a row, and all turns of an ask are one row", () => {
  const rows = waterfallOf(
    [
      activity(step("build"), 0, 10),
      activity(request(1), 10, 12, { cost: 0.25 }),
      activity(tool(1), 12, 20),
      activity(request(2), 20, 25, { cost: 0.5 }),
      activity(step("build"), 25, 30),
    ],
    30_000,
  );

  expect(rows).toMatchObject([
    { name: "build", ask: null, duration: 10_000, cost: null },
    {
      name: "fix",
      ask: { agent: "worker", ask: "fix" },
      duration: 15_000,
      cost: 0.75,
      bars: [{ start: 10_000, end: 25_000, isSlow: false }],
    },
    { name: "build", ask: null, duration: 5_000 },
  ]);
  expect([...rows[1]!.turns]).toEqual([
    [1, { duration: 10_000, cost: 0.25, isRunning: false }],
    [2, { duration: 5_000, cost: 0.5, isRunning: false }],
  ]);
});

test("a gap and a slow tool have their own bars", () => {
  const [row] = waterfallOf(
    [
      activity(request(1), 0, 10),
      activity(tool(1), 10, 400),
      activity(request(2), 400, 410),
      activity(request(3), 500, 510),
    ],
    510_000,
  );

  expect(row!.bars).toEqual([
    { start: 0, end: 10_000, isSlow: false },
    { start: 10_000, end: 400_000, isSlow: true },
    { start: 400_000, end: 410_000, isSlow: false },
    { start: 500_000, end: 510_000, isSlow: false },
  ]);
});

test("a running activity grows, and an interrupted one has no length", () => {
  const rows = waterfallOf(
    [
      activity(step("build"), 0, null, { state: "interrupted" }),
      activity(tool(1, 0), 5, null),
      activity(tool(1, 1), 5, 6),
    ],
    20_000,
  );

  expect(rows).toMatchObject([
    { state: "interrupted", duration: 0 },
    { state: "running", duration: 15_000 },
  ]);
});
