import { createSignal, flush, Show } from "solid-js";
import { now } from "./clock.ts";
import { type Connection, repeat } from "./connection.ts";
import { formatCents, toneOf } from "./format.ts";
import { type Answer, get, post } from "./requests.ts";
import { RunList } from "./run-list.tsx";
import { RunPage } from "./run-page.tsx";
import { isSameDay, type ListedRun } from "./run-tree.ts";

const UPDATE_EVERY = 2_000;

export type Access =
  | { readonly _tag: "SignedIn"; readonly token: string }
  | { readonly _tag: "SignedOut"; readonly problem: string };

const Summary = (props: { readonly runs: ReadonlyArray<ListedRun> }) => {
  const count = (tone: ReturnType<typeof toneOf>) =>
    props.runs.filter((run) => toneOf(run) === tone).length;
  const costToday = () =>
    props.runs
      .filter(({ createdAt }) => isSameDay(createdAt, now()))
      .reduce((total, { cost }) => total + cost, 0);

  return (
    <>
      <Show when={count("attention") > 0}>
        <span class="warn">
          {count("attention")} {count("attention") === 1 ? "needs" : "need"} you
        </span>
      </Show>
      <span class="muted">{count("working")} working</span>
      <span class="muted">{count("waiting")} waiting</span>
      <span class="muted end">Today {formatCents(costToday())}</span>
    </>
  );
};

/** A run that moves to another group loses the focus, so its link gets it back. */
function keepFocus(change: () => void) {
  const focused = document.querySelector<HTMLAnchorElement>("nav a.name:focus");
  change();
  flush();
  if (focused === null || document.activeElement === focused) return;

  const link = [
    ...document.querySelectorAll<HTMLAnchorElement>("nav a.name"),
  ].find(({ hash }) => hash === focused.hash);
  link?.focus({ preventScroll: true });
}

function Board(props: {
  readonly token: string;
  readonly runId: string | undefined;
  readonly onRefused: () => void;
}) {
  const [runs, setRuns] = createSignal<ReadonlyArray<ListedRun>>();
  const [isOffline, setOffline] = createSignal(false);

  const follow = <Body,>(answer: Answer<Body>) => {
    if (answer._tag === "Refused") props.onRefused();
    setOffline(answer._tag === "NoConnection");

    return answer;
  };
  const connection: Connection = {
    ask: async (path) => follow(await get({ path, token: props.token })),
    send: async (path, payload) =>
      follow(await post({ path, token: props.token }, payload)),
  };

  repeat({
    every: UPDATE_EVERY,
    work: async (isRemoved) => {
      const answer = await connection.ask<ReadonlyArray<ListedRun>>("/runs");
      if (answer._tag === "Success" && !isRemoved())
        keepFocus(() => setRuns(answer.body));

      return "continue";
    },
  });

  return (
    <>
      <div class="top">
        <a href="#/">Segno</a>
        <Summary runs={runs() ?? []} />
        <Show when={isOffline()}>
          <span class="bad" role="status">
            No connection to the server
          </span>
        </Show>
      </div>
      <div class={["split", { "has-run": props.runId !== undefined }]}>
        <Show when={runs()} fallback={<nav aria-label="Runs" />}>
          {(loaded) => <RunList runs={loaded()} selectedId={props.runId} />}
        </Show>
        <Show when={props.runId} keyed fallback={<main />}>
          {(id) => (
            <RunPage connection={connection} id={id} runs={runs() ?? []} />
          )}
        </Show>
      </div>
    </>
  );
}

const SignedOut = (props: { readonly problem: string }) => (
  <main class="signed-out">
    <h1>Segno</h1>
    <p class="bad" role="status">
      {props.problem}
    </p>
    <p>
      Run <code>segno board</code> to sign in
    </p>
  </main>
);

export function App(props: {
  readonly access: Access;
  readonly hash: string;
  readonly onRefused: () => void;
}) {
  const token = () =>
    props.access._tag === "SignedIn" ? props.access.token : undefined;
  const problem = () =>
    props.access._tag === "SignedOut" ? props.access.problem : "";
  const runId = () => /^#\/runs\/([\da-f-]{36})$/i.exec(props.hash)?.[1];

  return (
    <Show when={token()} keyed fallback={<SignedOut problem={problem()} />}>
      {(current) => (
        <Board token={current} runId={runId()} onRefused={props.onRefused} />
      )}
    </Show>
  );
}
