import type { RunSummary } from "../api.ts";
import { element, keyedList, link, type Row, setText } from "./dom.ts";
import {
  formatCost,
  formatDollars,
  formatDuration,
  formatTime,
  formatWorkflow,
  waitsOf,
} from "./format.ts";
import type { Page } from "./main.ts";
import { makeWaits } from "./waits.ts";

type ListedRun = typeof RunSummary.Encoded;

const UPDATE_EVERY = 2_000;

const COLUMNS = [
  "Workflow",
  "Status",
  "Waits for",
  "Started",
  "Duration",
  "Cost",
  "Limit",
];

function makeRow(run: ListedRun): Row<ListedRun> {
  const status = element("td");
  const waits = makeWaits();
  const duration = element("td");
  const cost = element("td");
  const costLimit = element("td");

  return {
    element: element(
      "tr",
      element("td", link(`#/runs/${run.id}`, formatWorkflow(run))),
      status,
      element("td", waits.element),
      element("td", formatTime(run.createdAt)),
      duration,
      cost,
      costLimit,
    ),
    update: (current) => {
      setText(status, current.status);
      waits.update(waitsOf(current));
      setText(duration, formatDuration(current.createdAt, current.endedAt));
      setText(cost, formatCost(current));
      setText(costLimit, formatDollars(current.costLimit));
    },
  };
}

export const showRunList: Page = async ({ main, ask, wait, signal }) => {
  const body = element("tbody");
  const update = keyedList<ListedRun>(body, { keyOf: ({ id }) => id, makeRow });

  main.replaceChildren(
    element("h1", "Runs"),
    element(
      "table",
      element(
        "thead",
        element("tr", ...COLUMNS.map((name) => element("th", name))),
      ),
      body,
    ),
  );

  while (!signal.aborted) {
    const answer = await ask<ReadonlyArray<ListedRun>>("/runs");
    if (answer._tag === "Success" && !signal.aborted) update(answer.body);

    await wait(UPDATE_EVERY);
  }
};
