/** Turns the events of a run into activities with a start, an end and a state. */
import type { SavedRunEvent } from "../api.ts";

type SavedEvent = typeof SavedRunEvent.Encoded;

export interface Activity {
  /** The number of the event that started it. */
  readonly number: number;
  readonly name: string;
  readonly startedAt: string;
  readonly endedAt: string | null;

  /** Interrupted: the worker stopped first, so the real end is unknown and `endedAt` is null. */
  readonly state: "running" | "done" | "failed" | "interrupted";
  readonly details: ReadonlyArray<string>;

  /** In dollars, for a request with a known cost. */
  readonly cost: number | null;
}

export interface Problem {
  readonly number: number;
  readonly at: string;
  readonly text: string;
}

export interface Ask {
  readonly agent: string;
  readonly ask: string;
}

export interface Timeline {
  /** The number of the last event. */
  readonly lastNumber: number;
  readonly activities: ReadonlyArray<Activity>;
  readonly problems: ReadonlyArray<Problem>;
  readonly turns: number;
  readonly isCancelRequested: boolean;

  /** In the order of their first request. */
  readonly asks: ReadonlyArray<Ask>;
  readonly runningByKey: ReadonlyMap<string, number>;
  readonly turnKeys: ReadonlySet<string>;
}

export const emptyTimeline: Timeline = {
  lastNumber: 0,
  activities: [],
  problems: [],
  turns: 0,
  isCancelRequested: false,
  asks: [],
  runningByKey: new Map(),
  turnKeys: new Set(),
};

interface Turn extends Ask {
  readonly turn: number;
}

const PROBLEM_LEVELS = ["WARN", "ERROR", "FATAL"];

const keyOf = (...parts: ReadonlyArray<string | number>) =>
  JSON.stringify(parts);

const stepKey = (step: string) => keyOf("step", step);

const requestKey = ({ agent, ask, turn }: Turn) =>
  keyOf("request", agent, ask, turn);

const toolKey = ({
  agent,
  ask,
  turn,
  index,
}: Turn & { readonly index: number }) => keyOf("tool", agent, ask, turn, index);

const nameOf = ({ agent, ask, turn }: Turn) =>
  `${agent} / ${ask}, turn ${turn}`;

export function addEvents(
  timeline: Timeline,
  events: ReadonlyArray<SavedEvent>,
): Timeline {
  const activities = [...timeline.activities];
  const problems = [...timeline.problems];
  const asks = [...timeline.asks];
  const runningByKey = new Map(timeline.runningByKey);
  const turnKeys = new Set(timeline.turnKeys);
  let { isCancelRequested } = timeline;

  const interrupt = (key: string) => {
    const index = runningByKey.get(key);
    if (index === undefined) return;

    activities[index] = { ...activities[index]!, state: "interrupted" };
    runningByKey.delete(key);
  };

  const interruptAll = () => {
    for (const key of runningByKey.keys()) interrupt(key);
  };

  for (const { number, createdAt, event } of events) {
    const start = (
      key: string,
      name: string,
      details: ReadonlyArray<string> = [],
    ) => {
      interrupt(key);
      runningByKey.set(key, activities.length);
      activities.push({
        number,
        name,
        startedAt: createdAt,
        endedAt: null,
        state: "running",
        details,
        cost: null,
      });
    };

    const end = (
      key: string,
      state: "done" | "failed",
      more: {
        readonly details: ReadonlyArray<string>;
        readonly cost: number | null;
      } = { details: [], cost: null },
    ) => {
      const index = runningByKey.get(key);
      if (index === undefined) return;

      const activity = activities[index]!;
      activities[index] = {
        ...activity,
        endedAt: createdAt,
        state,
        details: [...activity.details, ...more.details],
        cost: more.cost,
      };
      runningByKey.delete(key);
    };

    const addProblem = (text: string) =>
      problems.push({ number, at: createdAt, text });

    switch (event._tag) {
      case "WorkerStarted":
      case "Suspended":
      case "Ended":
        interruptAll();
        break;

      case "WorkerCrashed": {
        interruptAll();
        const reason =
          event.exitCode === null
            ? "a signal stopped it"
            : `exit code ${event.exitCode}`;
        addProblem(`The worker crashed: ${reason}`);
        break;
      }

      case "StepStarted":
        start(stepKey(event.step), `Step ${event.step}`);
        break;

      case "StepEnded":
        end(stepKey(event.step), event.failure === null ? "done" : "failed");
        if (event.failure !== null)
          addProblem(`Step ${event.step} failed: ${event.failure}`);
        break;

      case "RequestStarted": {
        const { agent, ask } = event;
        const isKnownAsk = asks.some(
          (known) => known.agent === agent && known.ask === ask,
        );
        if (!isKnownAsk) asks.push({ agent, ask });

        turnKeys.add(requestKey(event));
        start(requestKey(event), `Request of ${nameOf(event)}`, [event.model]);
        break;
      }

      case "RequestEnded":
        end(requestKey(event), "done", {
          details: [event.finishReason],
          cost: event.cost,
        });
        break;

      case "RequestFailed":
        end(requestKey(event), "failed");
        addProblem(`Request of ${nameOf(event)} failed: ${event.reason}`);
        break;

      case "ToolStarted":
        start(toolKey(event), `Tool ${event.tool} of ${nameOf(event)}`);
        break;

      case "ToolEnded":
        end(toolKey(event), event.isFailure ? "failed" : "done");
        if (event.isFailure)
          addProblem(`Tool ${event.tool} of ${nameOf(event)} failed`);
        break;

      case "LogWritten": {
        if (!PROBLEM_LEVELS.includes(event.level)) break;

        const annotations = Object.entries(event.annotations).map(
          ([name, value]) => `${name}: ${value}`,
        );
        addProblem(
          [`${event.level}: ${event.message}`, ...annotations].join("\n"),
        );
        break;
      }

      case "ChildRunRefused":
        addProblem(`The run ${event.name} did not start: ${event.reason}`);
        break;

      case "CancelRequested":
        isCancelRequested = true;
        break;

      case "ChildRunStarted":
      case "ApprovalRequested":
      case "ApprovalGiven":
      case "CostLimitReached":
      case "CostLimitChanged":
        break;
    }
  }

  return {
    lastNumber: events.at(-1)?.number ?? timeline.lastNumber,
    activities,
    problems,
    turns: turnKeys.size,
    isCancelRequested,
    asks,
    runningByKey,
    turnKeys,
  };
}
