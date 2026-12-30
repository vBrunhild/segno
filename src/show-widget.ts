/** Shows widgets on the page of a run. */
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { WorkflowEngine } from "effect/workflow";
import { Widget, WidgetName } from "./api.ts";
import { retryOrStop } from "./process-worker-service.ts";

type Counts = {
  /** How often the run showed each widget before this replay. */
  readonly saved: ReadonlyMap<string, number>;

  /** How often this replay showed each widget. */
  readonly shown: Map<string, number>;
};

/** Each replay of a workflow has a new instance. */
const countsByInstance = new WeakMap<
  WorkflowEngine.WorkflowInstance["Service"],
  Counts
>();

const decodeSaved = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ name: Schema.String, shown: Schema.Int })),
);

const readCounts = Effect.fn("readCounts")(function* () {
  const instance = yield* WorkflowEngine.WorkflowInstance;
  const known = countsByInstance.get(instance);
  if (known !== undefined) return known;

  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name, shown FROM widgets WHERE run_id = ${instance.executionId}
  `.pipe(
    Effect.flatMap((rows) => decodeSaved(rows)),
    retryOrStop,
  );

  // Another fiber can read them at the same time, and both must use the same counts.
  const counts = countsByInstance.get(instance) ?? {
    saved: new Map(rows.map(({ name, shown }) => [name, shown])),
    shown: new Map(),
  };
  countsByInstance.set(instance, counts);

  return counts;
});

const decodeName = Schema.decodeEffect(WidgetName);
const encodeWidget = Schema.encodeEffect(Schema.toCodecJson(Widget));

/**
 * Shows a widget on the page of the run, also after the run ended. A widget with the same name
 * replaces the earlier one. The name is its title and has at most 60 letters, digits, spaces,
 * dots, dashes and underscores. Never call this in a step, because a replay skips the step.
 */
export const showWidget = Effect.fn("showWidget")(function* (
  name: string,
  widget: Widget,
) {
  const validName = yield* decodeName(name).pipe(Effect.orDie);
  const json = yield* encodeWidget(widget).pipe(Effect.orDie);

  const { saved, shown } = yield* readCounts();
  const count = (shown.get(validName) ?? 0) + 1;
  shown.set(validName, count);

  // A replay shows all earlier widgets again, and they are older than the saved one.
  if (count <= (saved.get(validName) ?? 0)) return;

  const { executionId } = yield* WorkflowEngine.WorkflowInstance;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO widgets (run_id, name, widget, shown)
    VALUES (${executionId}, ${validName}, ${JSON.stringify(json)}::text::json, ${count})
    ON CONFLICT (run_id, name) DO UPDATE
      SET widget = excluded.widget, shown = excluded.shown
      WHERE widgets.shown < excluded.shown
  `.pipe(retryOrStop);
});
