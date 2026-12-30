import { createMemo, createSignal, For, Show } from "solid-js";
import type { Run, SavedRunEvent } from "../api.ts";
import { Actions } from "./actions.tsx";
import { now } from "./clock.ts";
import { type Connection, repeat } from "./connection.ts";
import { RunningActivity } from "./conversation.tsx";
import {
  formatApiKeys,
  formatCents,
  formatClock,
  formatJson,
  formatWorkflow,
  runDuration,
  titleOf,
  waitsOf,
} from "./format.ts";
import { Dot } from "./run-list.tsx";
import type { ListedRun } from "./run-tree.ts";
import { TimelineView } from "./timeline-view.tsx";
import {
  type Activity,
  addEvents,
  emptyTimeline,
  type Timeline,
} from "./timeline.ts";
import { Waits } from "./waits.tsx";
import { waterfallOf } from "./waterfall.ts";
import { Widgets } from "./widgets.tsx";

type ShownRun = typeof Run.Encoded;
type Events = ReadonlyArray<typeof SavedRunEvent.Encoded>;

const UPDATE_EVERY = 1_000;

/** The API returns at most this number of events. */
const MOST_EVENTS = 1_000;

function Header(props: {
  readonly connection: Connection;
  readonly run: ShownRun;
  readonly parent: ListedRun | undefined;
  readonly isCancelRequested: boolean;
}) {
  const status = () =>
    props.run.endedAt === null && props.isCancelRequested
      ? `${props.run.status}, cancel requested`
      : props.run.status;

  return (
    <header>
      <a class="back" href="#/">
        All runs
      </a>
      <div class="title">
        <Dot run={props.run} />
        <h1>{titleOf(props.run)}</h1>
        <span class="muted">{status()}</span>
      </div>
      <Actions connection={props.connection} run={props.run} />
      <p class="muted origin">
        {formatWorkflow(props.run)}
        <Show when={props.run.parentId}>
          {(id) => (
            <>
              {" · started by "}
              <a href={`#/runs/${id()}`}>
                {props.parent === undefined ? "a run" : titleOf(props.parent)}
              </a>
            </>
          )}
        </Show>
      </p>
    </header>
  );
}

function Facts(props: { readonly run: ShownRun; readonly turns: number }) {
  const usedPart = () => Math.min(1, props.run.cost / props.run.costLimit);
  // While a run works, its cost is always incomplete, so only the end says it.
  const isIncomplete = () =>
    props.run.endedAt !== null && !props.run.isCostComplete;

  return (
    <dl class="facts">
      <div>
        <dt>Time</dt>
        <dd>{runDuration(props.run, now())}</dd>
      </div>
      <div>
        <dt>Cost of {formatCents(props.run.costLimit)}</dt>
        <dd>
          {isIncomplete() ? "at least " : ""}
          {formatCents(props.run.cost)}
        </dd>
        <div class="bar">
          <i style={{ width: `${100 * usedPart()}%` }} />
        </div>
      </div>
      <div>
        <dt>Turns</dt>
        <dd>{props.turns === 0 ? "—" : props.turns}</dd>
      </div>
      <Show when={props.run.attempt > 1}>
        <div>
          <dt>Attempt</dt>
          <dd>{props.run.attempt}</dd>
        </div>
      </Show>
      <Show when={formatApiKeys(props.run)}>
        {(keys) => (
          <div>
            <dt>API keys</dt>
            <dd>{keys()}</dd>
          </div>
        )}
      </Show>
    </dl>
  );
}

function Now(props: {
  readonly connection: Connection;
  readonly run: ShownRun;
  readonly running: ReadonlyArray<Activity>;
}) {
  const waits = () => waitsOf(props.run);

  return (
    <Show when={props.running.length > 0 || waits().length > 0}>
      <section class="card now" aria-label="Now">
        <Show when={waits().length > 0}>
          <Waits waits={waits()} />
        </Show>
        <For each={props.running} keyed={({ number }) => number}>
          {(activity) => (
            <RunningActivity
              connection={props.connection}
              runId={props.run.id}
              activity={activity()}
            />
          )}
        </For>
      </section>
    </Show>
  );
}

const Problems = (props: { readonly timeline: Timeline }) => (
  <Show when={props.timeline.problems.length > 0}>
    <details class="card json" aria-label="Problems" open={true}>
      <summary>
        Problems <span class="muted">{props.timeline.problems.length}</span>
      </summary>
      <ul class="problems">
        <For each={props.timeline.problems}>
          {({ at, text }) => (
            <li>
              <span class="muted">{formatClock(Date.parse(at))}</span>
              <span class="lines">{text}</span>
            </li>
          )}
        </For>
      </ul>
    </details>
  </Show>
);

const Failure = (props: { readonly run: ShownRun }) => (
  <Show when={props.run.failure}>
    {(failure) => (
      <section class="card json" aria-label="Failure">
        <pre class={{ bad: props.run.status === "failed" }}>{failure()}</pre>
      </section>
    )}
  </Show>
);

const Json = (props: {
  readonly title: string;
  readonly value: unknown;
  readonly isOpen: boolean;
}) => (
  <details class="card json" open={props.isOpen}>
    <summary>{props.title}</summary>
    <pre>{formatJson(props.value)}</pre>
  </details>
);

export function RunPage(props: {
  readonly connection: Connection;
  readonly id: string;
  readonly runs: ReadonlyArray<ListedRun>;
}) {
  const [run, setRun] = createSignal<ShownRun>();
  const [timeline, setTimeline] = createSignal(emptyTimeline);
  const [isMissing, setMissing] = createSignal(false);
  // The value of a signal changes only later, and the next page of events needs it now.
  let latest = emptyTimeline;

  /** Returns false if some events are missing. */
  const readEvents = async (id: string, isRemoved: () => boolean) => {
    while (!isRemoved()) {
      const answer = await props.connection.ask<Events>(
        `/runs/${id}/events?after=${latest.lastNumber}`,
      );
      if (answer._tag !== "Success") return false;
      if (answer.body.length === 0) return true;

      latest = addEvents(latest, answer.body);
      setTimeline(latest);
      if (answer.body.length < MOST_EVENTS) return true;
    }

    return false;
  };

  repeat({
    every: UPDATE_EVERY,
    work: async (isRemoved) => {
      const { id, connection } = props;

      // The run first: the events that follow then include the last one of an ended run.
      const answer = await connection.ask<ShownRun>(`/runs/${id}`);
      if (answer._tag === "NotFound") {
        setMissing(true);
        return "stop";
      }
      if (answer._tag !== "Success") return "continue";

      const isComplete = await readEvents(id, isRemoved);
      if (isRemoved()) return "stop";
      setRun(answer.body);

      return isComplete && answer.body.endedAt !== null ? "stop" : "continue";
    },
  });

  const end = () => {
    const endedAt = run()?.endedAt;
    return endedAt == null ? now() : Date.parse(endedAt);
  };
  const rows = createMemo(() => waterfallOf(timeline().activities, end()));
  const running = createMemo(() =>
    timeline().activities.filter(({ state }) => state === "running"),
  );

  return (
    <main>
      <Show when={isMissing()}>
        <p>This run does not exist</p>
        <p>
          <a href="#/">All runs</a>
        </p>
      </Show>
      <Show when={run()}>
        {(shown) => (
          <>
            <Header
              connection={props.connection}
              run={shown()}
              parent={props.runs.find(({ id }) => id === shown().parentId)}
              isCancelRequested={timeline().isCancelRequested}
            />
            <Facts run={shown()} turns={timeline().turns} />
            <Failure run={shown()} />
            <Now
              connection={props.connection}
              run={shown()}
              running={running()}
            />
            <Widgets run={shown()} runs={props.runs} />
            <Show when={shown().status === "succeeded"}>
              <Json title="Result" value={shown().result} isOpen={true} />
            </Show>
            <Problems timeline={timeline()} />
            <Show when={rows().length > 0}>
              <TimelineView
                connection={props.connection}
                runId={shown().id}
                rows={rows()}
                end={end()}
              />
            </Show>
            <Json title="Input" value={shown().input} isOpen={false} />
          </>
        )}
      </Show>
    </main>
  );
}
