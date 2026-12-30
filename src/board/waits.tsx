import { For, Show } from "solid-js";
import type { Wait } from "./format.ts";

/** Links to the runs that a run waits for. */
export const Waits = (props: { readonly waits: ReadonlyArray<Wait> }) => (
  <span>
    {"Waits for "}
    <For each={props.waits} keyed={({ text }) => text}>
      {(wait, index) => (
        <>
          {index() === 0 ? "" : ", "}
          <Show when={wait().runId} fallback={wait().text}>
            {(id) => <a href={`#/runs/${id()}`}>{wait().text}</a>}
          </Show>
        </>
      )}
    </For>
  </span>
);
