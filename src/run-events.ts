/** The history of a run, for people and for the clients of the API. */
import { Context, Effect, Formatter, Layer, Logger } from "effect";
import { SqlClient } from "effect/sql";
import type { RunEvent, RunId } from "./api.ts";
import { ProcessWorker, retryOrStop } from "./process-worker-service.ts";

/**
 * The lock on the run gives the events their order: a client that asks for the events after a
 * number never misses one that is saved later.
 */
export const insertEvent = Effect.fn("insertEvent")(function* (
  runId: RunId,
  event: RunEvent,
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    WITH numbered AS (
      UPDATE runs SET event_count = event_count + 1 WHERE id = ${runId}
      RETURNING id, event_count
    )
    INSERT INTO run_events (run_id, number, event)
    SELECT id, event_count, ${JSON.stringify(event)}::text::json FROM numbered
  `;
});

export class RunEvents extends Context.Service<
  RunEvents,
  {
    /** Returns when the event is saved. */
    record(event: RunEvent): Effect.Effect<void>;
  }
>()("segno/run-events/RunEvents") {
  static readonly layer = (runId: RunId) =>
    Layer.effect(
      RunEvents,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const worker = yield* ProcessWorker;

        return RunEvents.of({
          record: Effect.fn("RunEvents.record")((event) =>
            insertEvent(runId, event).pipe(
              retryOrStop,
              Effect.provideService(ProcessWorker, worker),
              Effect.provideService(SqlClient.SqlClient, sql),
            ),
          ),
        });
      }),
    );
}

const LONGEST_LOG = 10_000;

const textOf = (value: unknown) =>
  (typeof value === "string" ? value : Formatter.format(value)).slice(
    0,
    LONGEST_LOG,
  );

const logWritten = (
  entry: ReturnType<typeof Logger.formatStructured.log>,
): RunEvent => {
  const { level, message, cause, annotations } = entry;
  const parts = cause === undefined ? [message] : [message, cause];

  return {
    _tag: "LogWritten",
    level,
    message: textOf(parts.map((part) => textOf(part)).join("\n")),
    annotations: Object.fromEntries(
      Object.entries(annotations).map(([key, value]) => [key, textOf(value)]),
    ),
  };
};

/** Also saves each log as an event. A crash can lose the logs of the last moment. */
export const logEventsLayer = Logger.layer(
  [
    Effect.gen(function* () {
      const events = yield* RunEvents;

      return yield* Logger.batched(Logger.formatStructured, {
        window: "200 millis",
        flush: (entries) =>
          Effect.forEach(entries, (entry) => events.record(logWritten(entry)), {
            discard: true,
          }),
      });
    }),
  ],
  { mergeWithExisting: true },
);
