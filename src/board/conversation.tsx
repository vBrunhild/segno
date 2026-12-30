import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  Show,
  Switch,
} from "solid-js";
import type { Conversation as ConversationSchema } from "../api.ts";
import { now } from "./clock.ts";
import type { Connection } from "./connection.ts";
import {
  formatDollars,
  formatDuration,
  formatJson,
  formatResult,
} from "./format.ts";
import type { Activity, Ask } from "./timeline.ts";
import { SLOW, type TurnTotals, type WaterfallRow } from "./waterfall.ts";

type Conversation = typeof ConversationSchema.Encoded;
type Turn = Conversation["turns"][number];
type Part = Turn["parts"][number];

const load = (
  { ask }: Connection,
  runId: string,
  { agent, ask: name }: Ask,
) => {
  const query = new URLSearchParams({ agent, ask: name });

  return ask<Conversation>(`/runs/${runId}/conversation?${query}`);
};

/** A command as its text, and other parameters as JSON. */
function formatParams(params: unknown) {
  const isCommand =
    typeof params === "object" &&
    params !== null &&
    "command" in params &&
    typeof params.command === "string";

  return isCommand ? (params.command as string) : formatJson(params);
}

function previewOf({ parts }: Turn) {
  const call = parts.find((part) => part._tag === "ToolCall");
  if (call !== undefined) return `${call.tool} ${formatParams(call.params)}`;

  return parts.find((part) => part._tag === "Text")?.text ?? "";
}

const Result = (props: {
  readonly result: Extract<Part, { _tag: "ToolCall" }>["result"];
}) => (
  <Show when={props.result} fallback={<p class="muted">No saved result</p>}>
    {(result) => (
      <>
        <h4 class={{ bad: result().isFailure }}>
          {result().isFailure ? "Failure" : "Result"}
        </h4>
        <pre>{formatResult(result().value)}</pre>
      </>
    )}
  </Show>
);

function PartView(props: { readonly part: Part }) {
  const partOf = <Tag extends Part["_tag"]>(tag: Tag) =>
    props.part._tag === tag
      ? (props.part as Extract<Part, { _tag: Tag }>)
      : undefined;

  return (
    <Switch>
      <Match when={partOf("Text")}>
        {(part) => <p class="lines">{part().text}</p>}
      </Match>
      <Match when={partOf("Reasoning")}>
        {(part) => (
          <>
            <h4>Reasoning</h4>
            <p class="lines muted">{part().text}</p>
          </>
        )}
      </Match>
      <Match when={partOf("ToolCall")}>
        {(part) => (
          <>
            <h4>{part().tool}</h4>
            <pre>{formatParams(part().params)}</pre>
            <Result result={part().result} />
          </>
        )}
      </Match>
      <Match when={partOf("Other")}>
        {(part) => <pre>{formatJson(part().value)}</pre>}
      </Match>
    </Switch>
  );
}

const TurnView = (props: {
  readonly turn: Turn;
  readonly totals: TurnTotals | undefined;
}) => (
  <details class="turn">
    <summary>
      <span class="muted">{props.turn.turn}</span>
      <code>{previewOf(props.turn)}</code>
      <span class={["number", { warn: (props.totals?.duration ?? 0) >= SLOW }]}>
        {props.totals === undefined
          ? "—"
          : formatDuration(props.totals.duration)}
      </span>
      <span class="number muted cost">
        {props.totals?.cost == null ? "—" : formatDollars(props.totals.cost)}
      </span>
    </summary>
    <div class="parts">
      {/* By place: each load makes new objects, and a new element loses its scroll position. */}
      <For each={props.turn.parts} keyed={false}>
        {(part) => <PartView part={part()} />}
      </For>
    </div>
  </details>
);

/** Loads the conversation again after each turn. */
export function ConversationView(props: {
  readonly connection: Connection;
  readonly runId: string;
  readonly ask: Ask;
  readonly row: WaterfallRow;
}) {
  const [conversation, setConversation] = createSignal<Conversation>();
  const [isMissing, setMissing] = createSignal(false);
  // The row is new each second. Only a memo stops the effect while the text stays the same.
  const version = createMemo(
    () => `${props.row.turns.size} ${props.row.state}`,
  );

  createEffect(version, () => {
    let isOld = false;
    void load(props.connection, props.runId, props.ask).then((answer) => {
      if (isOld) return;

      setMissing(answer._tag !== "Success");
      if (answer._tag === "Success") setConversation(answer.body);
    });

    return () => {
      isOld = true;
    };
  });

  return (
    <div class="conversation">
      <Show when={isMissing()}>
        <p class="bad">The conversation did not load</p>
      </Show>
      <Show when={conversation()}>
        {(loaded) => (
          <>
            <details class="turn">
              <summary>
                <span />
                <span>Prompt</span>
              </summary>
              <div class="parts">
                <p class="lines">
                  {loaded().prompt ?? "The prompt was not saved"}
                </p>
              </div>
            </details>
            <For each={loaded().turns} keyed={({ turn }) => turn}>
              {(turn) => (
                <TurnView
                  turn={turn()}
                  totals={props.row.turns.get(turn().turn)}
                />
              )}
            </For>
          </>
        )}
      </Show>
    </div>
  );
}

/** What a running step, request or tool does. */
export function RunningActivity(props: {
  readonly connection: Connection;
  readonly runId: string;
  readonly activity: Activity;
}) {
  const [command, setCommand] = createSignal<string>();
  const work = () => props.activity.work;
  const elapsed = () => now() - Date.parse(props.activity.startedAt);
  const label = () => {
    const current = work();
    if (current.type === "step") return "";

    const doing = current.type === "tool" ? current.tool : current.model;
    return `${current.ask} · turn ${current.turn} · ${doing}`;
  };

  createEffect(work, (current) => {
    if (current.type !== "tool") return;

    // The events have no parameters, but the saved conversation has them.
    void load(props.connection, props.runId, current).then((answer) => {
      if (answer._tag !== "Success") return;

      const call = answer.body.turns
        .find(({ turn }) => turn === current.turn)
        ?.parts.filter((part) => part._tag === "ToolCall")[current.index];
      if (call !== undefined) setCommand(formatParams(call.params));
    });
  });

  const name = () => {
    const current = work();
    return current.type === "step" ? current.step : current.agent;
  };

  return (
    <div class="activity">
      <div class="line">
        <strong>{name()}</strong>
        <span class="muted">{label()}</span>
        <span
          class={[
            "number",
            "end",
            { warn: work().type !== "step" && elapsed() >= SLOW },
          ]}
        >
          {formatDuration(elapsed())}
        </span>
      </div>
      <Show when={command()}>{(text) => <pre>{text()}</pre>}</Show>
    </div>
  );
}
