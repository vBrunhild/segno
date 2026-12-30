import { createSignal, For, Match, Show, Switch } from "solid-js";
import { now } from "./clock.ts";
import {
  doingOf,
  formatCents,
  formatClock,
  formatWorkflow,
  runDuration,
  statusOf,
  titleOf,
  toneOf,
  waitsOf,
} from "./format.ts";
import { groupRuns, type ListedRun, type RunNode } from "./run-tree.ts";
import { Waits } from "./waits.tsx";

/** More ended child runs are behind a button. */
const SHOWN_ENDED = 5;

/** More important than what the run does or waits for. */
const IN_TRANSITION = new Set(["stopping", "cancelling", "pausing", "paused"]);

export const Dot = (props: { readonly run: ListedRun }) => (
  <span
    class={["dot", toneOf(props.run)]}
    role="img"
    aria-label={statusOf(props.run)}
    title={statusOf(props.run)}
  />
);

function Doing(props: { readonly run: ListedRun }) {
  const doing = () => doingOf(props.run, now());

  return <span class={{ warn: doing().isSlow }}>{doing().text}</span>;
}

const RunDetail = (props: { readonly run: ListedRun }) => (
  <Switch
    fallback={`${formatClock(Date.parse(props.run.createdAt))} · ${runDuration(props.run, now())}`}
  >
    <Match when={IN_TRANSITION.has(statusOf(props.run))}>
      {statusOf(props.run)}
    </Match>
    <Match
      when={props.run.status === "running" && toneOf(props.run) === "working"}
    >
      <Doing run={props.run} />
    </Match>
    <Match when={waitsOf(props.run).length > 0}>
      <Waits waits={waitsOf(props.run)} />
    </Match>
    <Match when={props.run.endedAt === null}>{statusOf(props.run)}</Match>
    <Match when={props.run.status === "failed"}>
      <span class="bad">Failed after {runDuration(props.run, now())}</span>
    </Match>
    <Match when={props.run.status === "cancelled"}>
      Cancelled after {runDuration(props.run, now())}
    </Match>
  </Switch>
);

function RunBranch(props: {
  readonly node: RunNode;
  readonly depth: number;
  readonly selectedId: string | undefined;
}) {
  const [showsAll, setShowsAll] = createSignal(false);
  const run = () => props.node.run;
  const children = () => {
    const all = props.node.children;
    if (showsAll()) return all;

    const ended = all.filter(({ run: { endedAt } }) => endedAt !== null);
    const hidden = new Set(ended.slice(SHOWN_ENDED));
    return all.filter((child) => !hidden.has(child));
  };
  const hiddenCount = () => props.node.children.length - children().length;

  return (
    <li>
      <div
        class={[
          "row",
          toneOf(run()),
          { selected: run().id === props.selectedId },
        ]}
        style={{ "--depth": String(props.depth) }}
      >
        <Dot run={run()} />
        <a
          class="name"
          href={`#/runs/${run().id}`}
          title={formatWorkflow(run())}
          aria-current={run().id === props.selectedId ? "page" : undefined}
        >
          {titleOf(run())}
        </a>
        <span class="muted">
          {run().cost > 0 ? formatCents(run().cost) : ""}
        </span>
        <span class="detail">
          <RunDetail run={run()} />
        </span>
      </div>
      <Show when={props.node.children.length > 0}>
        <ul>
          <For each={children()} keyed={(child) => child.run.id}>
            {(child) => (
              <RunBranch
                node={child()}
                depth={props.depth + 1}
                selectedId={props.selectedId}
              />
            )}
          </For>
        </ul>
        <Show when={hiddenCount() > 0}>
          <button
            type="button"
            class="more"
            style={{ "--depth": String(props.depth + 1) }}
            onClick={() => setShowsAll(true)}
          >
            {hiddenCount()} more
          </button>
        </Show>
      </Show>
    </li>
  );
}

export const RunList = (props: {
  readonly runs: ReadonlyArray<ListedRun>;
  readonly selectedId: string | undefined;
}) => (
  <nav aria-label="Runs">
    <For
      each={groupRuns(props.runs, now())}
      keyed={({ title }) => title}
      fallback={<h2>No runs</h2>}
    >
      {(group) => (
        <section>
          <h2>{group().title}</h2>
          <ul>
            <For each={group().nodes} keyed={(node) => node.run.id}>
              {(node) => (
                <RunBranch
                  node={node()}
                  depth={0}
                  selectedId={props.selectedId}
                />
              )}
            </For>
          </ul>
        </section>
      )}
    </For>
  </nav>
);
