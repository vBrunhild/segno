import { Effect, Layer } from "effect";
import type { RunEvent } from "../api.ts";
import { RunEvents } from "../run-events.ts";

export const makeFakeRunEvents = () => {
  const recorded: Array<RunEvent> = [];

  const layer = Layer.succeed(RunEvents, {
    record: (event) => Effect.sync(() => void recorded.push(event)),
  });

  return { layer, recorded };
};
