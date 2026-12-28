/** The buttons that change a run. Each one asks for a confirmation that shows only facts from Segno. */
import type { Run } from "../api.ts";
import { element, keyedList, makeFacts, setText } from "./dom.ts";
import { formatCost, formatDollars, formatWorkflow } from "./format.ts";
import type { PageContext } from "./main.ts";
import type { Answer } from "./requests.ts";

type ShownRun = typeof Run.Encoded;

interface Action {
  readonly key: string;
  readonly title: string;
  readonly path: string;
  readonly explanation: string;
  readonly facts: ReadonlyArray<readonly [name: string, value: string]>;

  /** Without it, the payload is empty. */
  readonly payload?: unknown;
}

const LIMIT = "limit";

const actionsFor = (run: ShownRun): ReadonlyArray<Action> => [
  ...run.pendingApprovals.map((approval) => ({
    key: JSON.stringify(["approve", approval]),
    title: `Approve ${approval}`,
    path: "approve",
    explanation: "The run continues after the approval.",
    facts: [["Approval", approval]] as const,
    payload: { approval },
  })),
  {
    key: LIMIT,
    title: "Raise the cost limit",
    path: "cost-limit",
    explanation: "The run continues if it waits for a higher limit.",
    facts: [],
  },
  {
    key: "cancel",
    title: "Cancel the run",
    path: "cancel",
    explanation:
      "A running step ends first. You cannot continue a cancelled run.",
    facts: [],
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

function makeLimitInput() {
  const input = element("input");
  input.type = "number";
  input.step = "any";
  input.required = true;

  let lowest = 0;
  const check = () =>
    input.setCustomValidity(
      input.valueAsNumber > lowest
        ? ""
        : `Enter more than ${formatDollars(lowest)}`,
    );
  input.addEventListener("input", check);

  return {
    element: input,
    update: ({ costLimit, cost }: ShownRun) => {
      // A run stays suspended while its cost is not below its limit.
      lowest = Math.max(costLimit, cost);
      check();
    },
  };
}

interface Confirmation {
  readonly update: (run: ShownRun) => void;
}

function openConfirmation(
  { main, send }: PageContext,
  run: ShownRun,
  action: Action,
): Confirmation {
  const facts = makeFacts();
  const limit = action.key === LIMIT ? makeLimitInput() : undefined;

  const update = (current: ShownRun) => {
    facts.set("Workflow", formatWorkflow(current));
    facts.set("Run", current.id);
    facts.set("Status", current.status);
    facts.set("Cost", formatCost(current));
    facts.set("Limit", formatDollars(current.costLimit));
    limit?.update(current);
  };
  update(run);
  for (const [name, value] of action.facts) facts.set(name, value);

  const problem = element("p");
  problem.className = "problem";
  const back = element("button", "Back");
  back.type = "button";
  const confirm = element("button", action.title);

  const form = element(
    "form",
    element("h2", action.title),
    facts.element,
    element("p", action.explanation),
    ...(limit === undefined
      ? []
      : [element("label", "New limit in dollars", limit.element)]),
    problem,
    back,
    confirm,
  );
  const dialog = element("dialog", form);

  back.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => dialog.remove());
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    confirm.disabled = true;

    const payload =
      limit === undefined
        ? (action.payload ?? {})
        : { costLimit: limit.element.valueAsNumber };
    const answer = await send(`/runs/${run.id}/${action.path}`, payload);

    if (answer._tag === "Success") {
      dialog.close();
      return;
    }
    setText(problem, problemOf(answer));
    confirm.disabled = false;
  });

  main.append(dialog);
  dialog.showModal();

  return { update };
}

/** Hidden after the end of the run. */
export function makeActions(context: PageContext, first: ShownRun) {
  let run = first;
  let confirmation: Confirmation | undefined;
  const buttons = element("div");
  buttons.className = "actions";

  const updateButtons = keyedList<Action>(buttons, {
    keyOf: ({ key }) => key,
    makeRow: (action) => {
      const button = element("button", action.title);
      button.addEventListener("click", () => {
        confirmation = openConfirmation(context, run, action);
      });

      return { element: button, update: () => {} };
    },
  });

  return {
    element: buttons,
    update: (current: ShownRun) => {
      run = current;
      confirmation?.update(run);
      buttons.hidden = run.endedAt !== null;
      updateButtons(actionsFor(run));
    },
  };
}
