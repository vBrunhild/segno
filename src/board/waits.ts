import { element, keyedList, link } from "./dom.ts";
import type { Wait } from "./format.ts";

/** One line for each wait. A wait for a run links to that run. */
export function makeWaits() {
  const list = element("div");
  const update = keyedList<Wait>(list, {
    keyOf: ({ text, runId }) => JSON.stringify([text, runId]),
    makeRow: ({ text, runId }) => ({
      element: element(
        "div",
        runId === null ? text : link(`#/runs/${runId}`, text),
      ),
      update: () => {},
    }),
  });

  return { element: list, update };
}
