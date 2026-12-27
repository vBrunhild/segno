/** The buttons that change a run. Each one asks for a confirmation that shows only facts from Segno. */
import type { Run } from "../api.ts";
import { element, keyedList, setText } from "./dom.ts";
import { formatCost, formatDollars } from "./format.ts";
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

function makeLimitInput(run: ShownRun) {
  const input = element("input");
  input.type = "number";
  input.step = "any";
  input.required = true;

  const check = () =>
    input.setCustomValidity(
      input.valueAsNumber > run.costLimit
        ? ""
        : `Enter more than ${formatDollars(run.costLimit)}`,
    );
  input.addEventListener("input", check);
  check();

  return input;
}

function openConfirmation(
  { main, send }: PageContext,
  run: ShownRun,
  action: Action,
) {
  const facts = [
    ["Workflow", run.workflow],
    ["Run", run.id],
    ["Status", run.status],
    ["Cost", formatCost(run)],
    ["Limit", formatDollars(run.costLimit)],
    ...action.facts,
  ] as const;

  const limit = action.key === LIMIT ? makeLimitInput(run) : undefined;
  const problem = element("p");
  problem.className = "problem";
  const back = element("button", "Back");
  back.type = "button";
  const confirm = element("button", action.title);

  const form = element(
    "form",
    element("h2", action.title),
    element(
      "dl",
      ...facts.flatMap(([name, value]) => [
        element("dt", name),
        element("dd", value),
      ]),
    ),
    element("p", action.explanation),
    ...(limit === undefined
      ? []
      : [element("label", "New limit in dollars", limit)]),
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
        : { costLimit: limit.valueAsNumber };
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
}

/** Hidden after the end of the run. */
export function makeActions(context: PageContext, first: ShownRun) {
  let run = first;
  const buttons = element("div");
  buttons.className = "actions";

  const updateButtons = keyedList<Action>(buttons, {
    keyOf: ({ key }) => key,
    makeRow: (action) => {
      const button = element("button", action.title);
      button.addEventListener("click", () =>
        openConfirmation(context, run, action),
      );

      return { element: button, update: () => {} };
    },
  });

  return {
    element: buttons,
    update: (current: ShownRun) => {
      run = current;
      buttons.hidden = run.endedAt !== null;
      updateButtons(actionsFor(run));
    },
  };
}
