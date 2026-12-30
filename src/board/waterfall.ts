/** Turns the activities of a run into the rows of a waterfall: one for each step and each ask. */
import type { Activity, Ask } from "./timeline.ts";

/** A request or a tool that takes longer is marked. */
export const SLOW = 5 * 60_000;

/** A shorter gap between two activities does not show. */
const SMALLEST_GAP = 5_000;

/** In milliseconds. */
export interface Bar {
  readonly start: number;
  readonly end: number;
  readonly isSlow: boolean;
}

export interface TurnTotals {
  readonly duration: number;
  readonly cost: number | null;
  readonly isRunning: boolean;
}

export interface WaterfallRow {
  readonly key: string;
  readonly name: string;

  /** Null for a step, which is code. */
  readonly ask: Ask | null;

  /** The state of the last activity. A failed request or tool does not fail its ask. */
  readonly state: Activity["state"];
  readonly bars: ReadonlyArray<Bar>;

  /** From the first start to the last known end. */
  readonly duration: number;
  readonly turns: ReadonlyMap<number, TurnTotals>;

  /** Null if no cost is known. */
  readonly cost: number | null;
}

const startOf = ({ startedAt }: Activity) => Date.parse(startedAt);

/** The end of an interrupted activity is unknown, so it has no length. */
function endOf(activity: Activity, now: number) {
  if (activity.state === "running") return Math.max(startOf(activity), now);

  return Date.parse(activity.endedAt ?? activity.startedAt);
}

function barsOf(activities: ReadonlyArray<Activity>, now: number) {
  const bars: Array<Bar> = [];

  for (const activity of activities) {
    const start = startOf(activity);
    const end = endOf(activity, now);
    const isSlow = activity.work.type !== "step" && end - start >= SLOW;
    const last = bars.at(-1);

    if (last?.isSlow === isSlow && start - last.end < SMALLEST_GAP)
      bars[bars.length - 1] = { ...last, end: Math.max(last.end, end) };
    else bars.push({ start, end, isSlow });
  }

  return bars;
}

function costOf(activities: ReadonlyArray<Activity>) {
  const costs = activities.flatMap(({ cost }) => (cost === null ? [] : [cost]));

  return costs.length === 0
    ? null
    : costs.reduce((total, cost) => total + cost, 0);
}

function durationOf(activities: ReadonlyArray<Activity>, now: number) {
  const starts = activities.map((activity) => startOf(activity));
  const ends = activities.map((activity) => endOf(activity, now));

  return Math.max(...ends) - Math.min(...starts);
}

const isRunning = ({ state }: Activity) => state === "running";

function turnsOf(activities: ReadonlyArray<Activity>, now: number) {
  const byTurn = Map.groupBy(activities, ({ work }) =>
    work.type === "step" ? 0 : work.turn,
  );

  return new Map(
    [...byTurn].map(([turn, own]) => [
      turn,
      {
        duration: durationOf(own, now),
        cost: costOf(own),
        isRunning: own.some(isRunning),
      },
    ]),
  );
}

export function waterfallOf(
  activities: ReadonlyArray<Activity>,
  now: number,
): ReadonlyArray<WaterfallRow> {
  const groups = Map.groupBy(activities, ({ number, work }) =>
    work.type === "step"
      ? JSON.stringify([number])
      : JSON.stringify([work.agent, work.ask]),
  );

  return [...groups].map(([key, own]) => {
    const { work } = own[0]!;
    const shared = {
      key,
      state: own.find(isRunning)?.state ?? own.at(-1)!.state,
      bars: barsOf(own, now),
      duration: durationOf(own, now),
      cost: costOf(own),
    };

    return work.type === "step"
      ? { ...shared, name: work.step, ask: null, turns: new Map() }
      : {
          ...shared,
          name: work.ask,
          ask: { agent: work.agent, ask: work.ask },
          turns: turnsOf(own, now),
        };
  });
}
