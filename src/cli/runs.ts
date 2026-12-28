import { Console, Effect, Redacted } from "effect";
import type { RunId } from "../api.ts";
import { connect } from "../client.ts";
import { printRun, printRuns } from "./output.ts";
import { ClientSettings } from "./settings.ts";

const ENDED_RUNS_SHOWN = 10;

const connectToServer = Effect.gen(function* () {
  const { token, url } = yield* ClientSettings;

  return yield* connect(Redacted.value(token), url.href);
});

export const showRuns = Effect.fn("showRuns")(function* () {
  const client = yield* connectToServer;
  const runs = yield* client.runs.list();
  if (runs.length === 0) return yield* Console.log("No runs yet");

  const inProgress = runs.filter((run) => run.endedAt === null);
  const ended = runs.filter((run) => run.endedAt !== null);

  yield* printRuns([...inProgress, ...ended.slice(0, ENDED_RUNS_SHOWN)]);
});

export const showRun = Effect.fn("showRun")(function* (id: RunId) {
  const client = yield* connectToServer;

  yield* printRun(yield* client.runs.get({ params: { id } }));
});

export const cancelRun = Effect.fn("cancelRun")(function* (id: RunId) {
  const client = yield* connectToServer;
  yield* client.runs.cancel({ params: { id } });

  yield* Console.log(
    `Segno will cancel the run ${id}. It ends after its cleanup.`,
  );
});
