import { describe, expect, test } from "bun:test";
import type { RunEvent } from "../api.ts";
import { addEvents, emptyTimeline, type Timeline } from "./timeline.ts";

const TURN = { agent: "worker", ask: "fix", turn: 1 };

const stepStarted = (step: string): RunEvent => ({ _tag: "StepStarted", step });

const stepEnded = (step: string, failure: string | null = null): RunEvent => ({
  _tag: "StepEnded",
  step,
  failure,
});

const requestStarted = (turn = 1): RunEvent => ({
  _tag: "RequestStarted",
  ...TURN,
  turn,
  model: "radius/model-a",
});

const requestFailed: RunEvent = {
  _tag: "RequestFailed",
  ...TURN,
  reason: "overloaded",
};

const requestEnded: RunEvent = {
  _tag: "RequestEnded",
  ...TURN,
  finishReason: "stop",
  cost: 0.25,
  inputTokens: 10,
  outputTokens: 5,
};

const tool = { ...TURN, tool: "look" };

const toolStarted = (index: number): RunEvent => ({
  _tag: "ToolStarted",
  ...tool,
  index,
});

const toolEnded = (index: number, isFailure = false): RunEvent => ({
  _tag: "ToolEnded",
  ...tool,
  index,
  isFailure,
});

const log = (level: string): RunEvent => ({
  _tag: "LogWritten",
  level,
  message: `A log with ${level}`,
  annotations: {},
});

const workerStarted: RunEvent = { _tag: "WorkerStarted" };

const workerCrashed: RunEvent = {
  _tag: "WorkerCrashed",
  crashes: 1,
  exitCode: 1,
};

const suspended: RunEvent = { _tag: "Suspended" };

const ended: RunEvent = {
  _tag: "Ended",
  status: "cancelled",
  failure: null,
};

/** The event with the number N happens in second N. */
const add = (timeline: Timeline, ...events: ReadonlyArray<RunEvent>) =>
  addEvents(
    timeline,
    events.map((event, index) => {
      const number = timeline.lastNumber + index + 1;
      return { number, createdAt: atSecond(number), event };
    }),
  );

const atSecond = (second: number) =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

const timelineOf = (...events: ReadonlyArray<RunEvent>) =>
  add(emptyTimeline, ...events);

const statesOf = ({ activities }: Timeline) =>
  activities.map(({ state }) => state);

describe("activities", () => {
  test("a crash interrupts a step, and its second start is a new activity", () => {
    const { activities } = timelineOf(
      stepStarted("build"),
      workerCrashed,
      workerStarted,
      stepStarted("build"),
      stepEnded("build"),
    );

    expect(activities).toMatchObject([
      { number: 1, state: "interrupted", endedAt: null },
      {
        number: 4,
        state: "done",
        startedAt: atSecond(4),
        endedAt: atSecond(5),
      },
    ]);
  });

  test.each([workerStarted, workerCrashed, suspended, ended])(
    "$_tag interrupts all running activities",
    (event) => {
      const timeline = timelineOf(requestStarted(), toolStarted(0), event);

      expect(statesOf(timeline)).toEqual(["interrupted", "interrupted"]);
    },
  );

  test("a second start interrupts the first one", () => {
    const timeline = timelineOf(
      stepStarted("build"),
      stepStarted("build"),
      stepEnded("build"),
    );

    expect(statesOf(timeline)).toEqual(["interrupted", "done"]);
  });

  test("an end without a start adds nothing", () => {
    const timeline = timelineOf(stepEnded("build"), requestEnded, toolEnded(0));

    expect(timeline.activities).toEqual([]);
  });

  test("two sends that fail and one that succeeds are one turn", () => {
    const timeline = timelineOf(
      requestStarted(),
      requestFailed,
      requestStarted(),
      requestFailed,
      requestStarted(),
      requestEnded,
    );

    expect(statesOf(timeline)).toEqual(["failed", "failed", "done"]);
    expect(timeline.turns).toBe(1);
    expect(timeline.activities[2]).toMatchObject({
      details: ["radius/model-a", "stop"],
      cost: 0.25,
    });
  });

  test("each tool that runs in parallel has its own end", () => {
    const both = timelineOf(toolStarted(0), toolStarted(1));
    expect(statesOf(both)).toEqual(["running", "running"]);

    const one = add(both, toolEnded(1));
    expect(statesOf(one)).toEqual(["running", "done"]);

    expect(statesOf(add(one, toolEnded(0, true)))).toEqual(["failed", "done"]);
  });

  test("the size of the batches changes nothing", () => {
    const events = [
      stepStarted("build"),
      requestStarted(),
      requestFailed,
      workerCrashed,
      requestStarted(2),
    ];
    let oneByOne = emptyTimeline;
    for (const event of events) oneByOne = add(oneByOne, event);

    expect(oneByOne).toEqual(timelineOf(...events));
  });
});

test("problems keep the order of the events, without other logs", () => {
  const { problems } = timelineOf(
    log("INFO"),
    log("WARN"),
    workerCrashed,
    requestStarted(),
    requestFailed,
    stepStarted("build"),
    stepEnded("build", "no space"),
    toolStarted(0),
    toolEnded(0, true),
    log("ERROR"),
    log("FATAL"),
  );

  expect(problems.map(({ number }) => number)).toEqual([2, 3, 5, 7, 9, 10, 11]);
  expect(problems.map(({ text }) => text)).toEqual([
    "WARN: A log with WARN",
    "The worker crashed: exit code 1",
    "Request of worker / fix, turn 1 failed: overloaded",
    "Step build failed: no space",
    "Tool look of worker / fix, turn 1 failed",
    "ERROR: A log with ERROR",
    "FATAL: A log with FATAL",
  ]);
});

test("the agents and their questions keep the order of the first request", () => {
  const { asks } = timelineOf(
    requestStarted(),
    { ...requestStarted(), agent: "reviewer" } as RunEvent,
    requestStarted(2),
  );

  expect(asks).toEqual([
    { agent: "worker", ask: "fix" },
    { agent: "reviewer", ask: "fix" },
  ]);
});
