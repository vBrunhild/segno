import type { Run, SavedRunEvent } from "../api.ts";
import { makeActions } from "./actions.ts";
import { makeConversations } from "./conversations.ts";
import {
  element,
  keyedList,
  link,
  makeFacts,
  type Row,
  setText,
} from "./dom.ts";
import {
  formatApiKeys,
  formatCost,
  formatDollars,
  formatDuration,
  formatJson,
  formatTime,
  formatWorkflow,
  waitsOf,
} from "./format.ts";
import type { Page, PageContext } from "./main.ts";
import {
  type Activity,
  addEvents,
  emptyTimeline,
  type Problem,
  type Timeline,
} from "./timeline.ts";
import { makeWaits } from "./waits.ts";

type ShownRun = typeof Run.Encoded;
type Events = ReadonlyArray<typeof SavedRunEvent.Encoded>;

const UPDATE_EVERY = 1_000;

/** The API returns at most this number of events. */
const MOST_EVENTS = 1_000;

function makeActivityRow(activity: Activity): Row<Activity> {
  const state = element("td");
  const duration = element("td");
  const details = element("td");
  const row = element(
    "tr",
    element("td", activity.name),
    state,
    element("td", formatTime(activity.startedAt)),
    duration,
    details,
  );

  return {
    element: row,
    update: (current) => {
      const { startedAt, endedAt, cost } = current;

      setText(state, current.state);
      state.classList.toggle("problem", current.state === "failed");
      setText(
        duration,
        current.state === "interrupted"
          ? ""
          : formatDuration(startedAt, endedAt),
      );
      setText(
        details,
        [
          ...current.details,
          ...(cost === null ? [] : [formatDollars(cost)]),
        ].join(", "),
      );
    },
  };
}

const makeProblemRow = ({ at, text }: Problem): Row<Problem> => {
  const problem = element("td", text);
  problem.className = "problem lines";

  return {
    element: element("tr", element("td", formatTime(at)), problem),
    update: () => {},
  };
};

/** A table that is hidden while it has no rows. */
function makeSection<Item extends { readonly number: number }>(options: {
  readonly title: string;
  readonly columns: ReadonlyArray<string>;
  readonly makeRow: (item: Item) => Row<Item>;
}) {
  const body = element("tbody");
  const updateRows = keyedList<Item>(body, {
    keyOf: ({ number }) => String(number),
    makeRow: options.makeRow,
  });
  const section = element(
    "section",
    element("h2", options.title),
    element(
      "table",
      element(
        "thead",
        element("tr", ...options.columns.map((name) => element("th", name))),
      ),
      body,
    ),
  );

  return {
    element: section,
    update: (items: ReadonlyArray<Item>) => {
      section.hidden = items.length === 0;
      updateRows(items);
    },
  };
}

const jsonSection = (title: string, value: unknown) =>
  element("section", element("h2", title), element("pre", formatJson(value)));

const ACTIVITY_COLUMNS = ["What", "State", "Started", "Duration", "Details"];

function makeView(context: PageContext, first: ShownRun) {
  const waits = makeWaits();
  const facts = makeFacts();
  facts.set("Status", first.status);
  facts.add("Waits for", waits.element);

  const now = makeSection<Activity>({
    title: "Now",
    columns: ACTIVITY_COLUMNS,
    makeRow: makeActivityRow,
  });
  const problems = makeSection<Problem>({
    title: "Problems",
    columns: ["Time", "Problem"],
    makeRow: makeProblemRow,
  });
  const history = makeSection<Activity>({
    title: "History",
    columns: ACTIVITY_COLUMNS,
    makeRow: makeActivityRow,
  });
  const conversations = makeConversations(context, first.id);
  const actions = makeActions(context, first);
  const outcome = element("div");

  context.main.replaceChildren(
    element("h1", formatWorkflow(first)),
    ...(first.parentId === null
      ? []
      : [element("p", link(`#/runs/${first.parentId}`, "Parent run"))]),
    facts.element,
    actions.element,
    outcome,
    now.element,
    problems.element,
    jsonSection("Input", first.input),
    conversations.element,
    history.element,
  );

  return (run: ShownRun, timeline: Timeline) => {
    actions.update(run);
    facts.set(
      "Status",
      run.endedAt === null && timeline.isCancelRequested
        ? `${run.status}, cancel requested`
        : run.status,
    );
    const current = waitsOf(run);
    waits.update(
      current.length === 0 ? [{ text: "nothing", runId: null }] : current,
    );
    facts.set("Started", formatTime(run.createdAt));
    facts.set("Duration", formatDuration(run.createdAt, run.endedAt));
    facts.set("Cost", formatCost(run));
    facts.set("Limit", formatDollars(run.costLimit));
    facts.set("API keys", formatApiKeys(run) || "default");
    facts.set("Turns", String(timeline.turns));

    if (run.endedAt !== null && outcome.childElementCount === 0)
      outcome.append(
        run.status === "succeeded"
          ? jsonSection("Result", run.result)
          : jsonSection("Failure", run.failure),
      );

    const { activities } = timeline;
    now.update(activities.filter(({ state }) => state === "running"));
    problems.update(timeline.problems);
    conversations.update(timeline.asks);
    history.update(activities.filter(({ state }) => state !== "running"));
  };
}

export const showRunPage =
  (id: string): Page =>
  async (context) => {
    const { main, ask, wait, signal } = context;
    let run: ShownRun | undefined;
    let timeline = emptyTimeline;
    let update: ReturnType<typeof makeView> | undefined;

    /** Returns false if some events are missing. */
    const readEvents = async () => {
      while (true) {
        const answer = await ask<Events>(
          `/runs/${id}/events?after=${timeline.lastNumber}`,
        );
        if (answer._tag !== "Success") return false;

        timeline = addEvents(timeline, answer.body);
        if (answer.body.length < MOST_EVENTS) return true;
      }
    };

    main.replaceChildren();

    while (!signal.aborted) {
      // The run first: the events that follow then include the last one of an ended run.
      const answer = await ask<ShownRun>(`/runs/${id}`);
      if (signal.aborted) return;

      if (answer._tag === "NotFound") {
        main.replaceChildren(
          element("p", "This run does not exist"),
          element("p", link("#/", "All runs")),
        );
        return;
      }

      if (answer._tag === "Success") run = answer.body;
      const isComplete = answer._tag === "Success" && (await readEvents());
      if (signal.aborted) return;

      if (run !== undefined) {
        update ??= makeView(context, run);
        update(run, timeline);

        if (isComplete && run.endedAt !== null) return;
      }

      await wait(UPDATE_EVERY);
    }
  };
