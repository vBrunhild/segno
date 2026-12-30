/** The buttons that change a run. Each one asks for a confirmation that shows only facts from Segno. */
import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import type { Run } from "../api.ts";
import type { Connection } from "./connection.ts";
import { formatCost, formatDollars, formatWorkflow } from "./format.ts";
import type { Answer } from "./requests.ts";

type ShownRun = typeof Run.Encoded;

interface Action {
  readonly key: string;
  readonly title: string;
  readonly path: string;
  readonly explanation: string;

  /** Null for the other actions. */
  readonly approval: string | null;
}

const LIMIT = "limit";

const actionsFor = (run: ShownRun): ReadonlyArray<Action> => [
  ...run.pendingApprovals.map((approval) => ({
    key: JSON.stringify(["approve", approval]),
    title: `Approve ${approval}`,
    path: "approve",
    explanation: "The run continues after the approval.",
    approval,
  })),
  {
    key: LIMIT,
    title: "Raise the cost limit",
    path: "cost-limit",
    explanation: "The run continues if it waits for a higher limit.",
    approval: null,
  },
  {
    key: "cancel",
    title: "Cancel the run",
    path: "cancel",
    explanation:
      "A running step ends first. You cannot continue a cancelled run.",
    approval: null,
  },
];

function problemOf({ _tag }: Answer<void>) {
  switch (_tag) {
    case "Success":
    case "Refused":
      return "";

    case "NotFound":
      return "The run does not ask for this";

    case "Conflict":
      return "The run has ended";

    case "NoConnection":
      return "The server did not confirm this. You can safely try again.";
  }
}

const Fact = (props: { readonly name: string; readonly value: string }) => (
  <>
    <dt>{props.name}</dt>
    <dd>{props.value}</dd>
  </>
);

function LimitInput(props: {
  readonly run: ShownRun;
  readonly ref: (input: HTMLInputElement) => void;
}) {
  let input!: HTMLInputElement;
  // A run stays suspended while its cost is not below its limit.
  const lowest = () => Math.max(props.run.costLimit, props.run.cost);
  const check = (limit: number) =>
    input.setCustomValidity(
      input.valueAsNumber > limit
        ? ""
        : `Enter more than ${formatDollars(limit)}`,
    );
  createEffect(lowest, check);

  return (
    <label>
      New limit in dollars
      <input
        ref={(element) => {
          input = element;
          props.ref(element);
        }}
        type="number"
        autocomplete="off"
        step="any"
        required
        onInput={() => check(lowest())}
      />
    </label>
  );
}

function Confirmation(props: {
  readonly connection: Connection;
  readonly run: ShownRun;
  readonly action: Action;
  readonly onClose: () => void;
}) {
  let dialog!: HTMLDialogElement;
  let limitInput: HTMLInputElement | undefined;
  const [problem, setProblem] = createSignal("");
  const [isSending, setSending] = createSignal(false);
  onSettled(() => dialog.showModal());

  const payload = () => {
    if (limitInput !== undefined)
      return { costLimit: limitInput.valueAsNumber };

    const { approval } = props.action;
    return approval === null ? {} : { approval };
  };

  const confirm = async (event: SubmitEvent) => {
    event.preventDefault();
    setSending(true);

    const { connection, run, action } = props;
    const answer = await connection.send(
      `/runs/${run.id}/${action.path}`,
      payload(),
    );
    if (answer._tag === "Success") {
      dialog.close();
      return;
    }

    setProblem(problemOf(answer));
    setSending(false);
  };

  return (
    <dialog
      ref={(element) => (dialog = element)}
      aria-labelledby="confirmation"
      onClose={() => props.onClose()}
    >
      <form onSubmit={confirm}>
        <h2 id="confirmation">{props.action.title}</h2>
        <dl>
          <Fact name="Workflow" value={formatWorkflow(props.run)} />
          <Fact name="Run" value={props.run.id} />
          <Fact name="Status" value={props.run.status} />
          <Fact name="Cost" value={formatCost(props.run)} />
          <Fact name="Limit" value={formatDollars(props.run.costLimit)} />
          <Show when={props.action.approval}>
            {(approval) => <Fact name="Approval" value={approval()} />}
          </Show>
        </dl>
        <p>{props.action.explanation}</p>
        <Show when={props.action.key === LIMIT}>
          <LimitInput run={props.run} ref={(input) => (limitInput = input)} />
        </Show>
        <p class="bad" role="alert">
          {problem()}
        </p>
        <div class="buttons">
          <button type="button" onClick={() => dialog.close()}>
            Back
          </button>
          <button class="primary" disabled={isSending()}>
            {props.action.title}
          </button>
        </div>
      </form>
    </dialog>
  );
}

/** An open confirmation stays after the end of the run, so that it can show the answer. */
export function Actions(props: {
  readonly connection: Connection;
  readonly run: ShownRun;
}) {
  const [opened, setOpened] = createSignal<Action | null>(null);

  return (
    <>
      <Show when={props.run.endedAt === null}>
        <div class="actions">
          <For each={actionsFor(props.run)} keyed={({ key }) => key}>
            {(action) => (
              <button
                type="button"
                class={{ primary: action().approval !== null }}
                onClick={() => setOpened(action())}
              >
                {action().title}
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={opened()}>
        {(action) => (
          <Confirmation
            connection={props.connection}
            run={props.run}
            action={action()}
            onClose={() => setOpened(null)}
          />
        )}
      </Show>
    </>
  );
}
