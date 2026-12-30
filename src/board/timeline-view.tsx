import { createMemo, createSignal, For, Show } from "solid-js";
import type { Connection } from "./connection.ts";
import { ConversationView } from "./conversation.tsx";
import {
  formatCents,
  formatClock,
  formatDuration,
  formatExactClock,
} from "./format.ts";
import type { WaterfallRow } from "./waterfall.ts";

/** More rows are behind a button. */
const SHOWN_ROWS = 200;

const AGENT_COLORS = 4;

/** Shorter timelines show the seconds. */
const SHORT = 5 * 60_000;

const LABELS = [0, 1 / 3, 2 / 3, 1];

interface Span {
  readonly start: number;
  readonly end: number;
}

function TrackLabels(props: { readonly span: Span }) {
  const labels = () => {
    const { start, end } = props.span;
    const format = end - start < SHORT ? formatExactClock : formatClock;

    return LABELS.map((part) => format(start + part * (end - start)));
  };

  return (
    <span class="labels">
      <For each={labels()} keyed={false}>
        {(label) => <span>{label()}</span>}
      </For>
    </span>
  );
}

const Track = (props: {
  readonly row: WaterfallRow;
  readonly span: Span;
  readonly agents: ReadonlyArray<string>;
}) => {
  const percent = (milliseconds: number) =>
    `${(100 * milliseconds) / Math.max(1, props.span.end - props.span.start)}%`;
  const color = () =>
    props.row.ask === null
      ? "code"
      : `agent-${props.agents.indexOf(props.row.ask.agent) % AGENT_COLORS}`;

  return (
    <span class="track">
      <For each={props.row.bars} keyed={false}>
        {(bar) => (
          <i
            class={[color(), { slow: bar().isSlow }]}
            style={{
              left: percent(bar().start - props.span.start),
              width: percent(bar().end - bar().start),
            }}
          />
        )}
      </For>
    </span>
  );
};

const NOTES = {
  running: "running",
  done: "",
  failed: "failed",
  interrupted: "interrupted",
};

function RowCells(props: {
  readonly row: WaterfallRow;
  readonly span: Span;
  readonly agents: ReadonlyArray<string>;
}) {
  const note = () => {
    const { ask, state, turns } = props.row;
    if (ask === null) return NOTES[state];

    return `${turns.size} ${turns.size === 1 ? "turn" : "turns"}`;
  };

  return (
    <>
      <span class="step" title={props.row.name}>
        {props.row.name} <span class="muted">{props.row.ask?.agent}</span>
      </span>
      <Track row={props.row} span={props.span} agents={props.agents} />
      <span class="number">
        {props.row.state === "interrupted" && props.row.ask === null
          ? "—"
          : formatDuration(props.row.duration)}
      </span>
      <span
        class={[
          "number",
          "note",
          props.row.ask === null && props.row.state === "failed"
            ? "bad"
            : "muted",
        ]}
      >
        {note()}
      </span>
      <span class="number muted cost">
        {props.row.cost === null ? "" : formatCents(props.row.cost)}
      </span>
    </>
  );
}

function AskRow(props: {
  readonly connection: Connection;
  readonly runId: string;
  readonly row: WaterfallRow;
  readonly span: Span;
  readonly agents: ReadonlyArray<string>;
}) {
  const [isOpen, setOpen] = createSignal(false);

  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary class="cells">
        <RowCells row={props.row} span={props.span} agents={props.agents} />
      </summary>
      <Show when={isOpen() && props.row.ask}>
        {(ask) => (
          <ConversationView
            connection={props.connection}
            runId={props.runId}
            ask={ask()}
            row={props.row}
          />
        )}
      </Show>
    </details>
  );
}

export function TimelineView(props: {
  readonly connection: Connection;
  readonly runId: string;
  readonly rows: ReadonlyArray<WaterfallRow>;

  /** The end of the run, or now. */
  readonly end: number;
}) {
  const [showsAll, setShowsAll] = createSignal(false);
  const rows = () => (showsAll() ? props.rows : props.rows.slice(-SHOWN_ROWS));
  const hiddenCount = () => props.rows.length - rows().length;
  const agents = createMemo(() => [
    ...new Set(
      props.rows.flatMap(({ ask }) => (ask === null ? [] : [ask.agent])),
    ),
  ]);
  const span = createMemo(() => ({
    start: Math.min(
      ...rows().flatMap(({ bars }) => bars.map(({ start }) => start)),
    ),
    end: props.end,
  }));

  return (
    <section class="card timeline" aria-label="Timeline">
      <div class="cells heading">
        <span>Step</span>
        <TrackLabels span={span()} />
        <span class="number">Time</span>
        <span class="note" />
        <span class="number cost">Cost</span>
      </div>
      <Show when={hiddenCount() > 0}>
        <button type="button" class="more" onClick={() => setShowsAll(true)}>
          {hiddenCount()} earlier
        </button>
      </Show>
      <For each={rows()} keyed={({ key }) => key}>
        {(row) => (
          <div class="entry">
            <Show
              when={row().ask !== null}
              fallback={
                <div class="cells">
                  <RowCells row={row()} span={span()} agents={agents()} />
                </div>
              }
            >
              <AskRow
                connection={props.connection}
                runId={props.runId}
                row={row()}
                span={span()}
                agents={agents()}
              />
            </Show>
          </div>
        )}
      </For>
    </section>
  );
}
