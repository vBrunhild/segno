/** Starts the child runs that workflows ask for, and sends cancels and ends to the runs. */
import { Effect, Layer, Schedule, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { ApiKeyChoice, RequestId, RunId, WorkflowName } from "../api.ts";
import { insertEvent } from "../run-events.ts";
import { sendCancel, sendChildEnded } from "./messages.ts";
import { Runs } from "./runs.ts";

const decodeRequests = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      parentId: RunId,
      name: Schema.String,
      requestId: RequestId,
      workflow: WorkflowName,
      input: Schema.Json,
      again: Schema.Boolean,
      source: Schema.NonEmptyString,
      apiKeys: ApiKeyChoice,
    }),
  ),
);

const decodeRuns = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: RunId, workflow: Schema.String })),
);

const decodeWaits = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ id: RunId, workflow: Schema.String, check: Schema.String }),
  ),
);

const relayRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const runs = yield* Runs;

  /** One failure must not stop the work for the other runs. The next round tries it again. */
  const forEachRun = <A extends { readonly id: RunId }, E, R>(
    items: ReadonlyArray<A>,
    body: (item: A) => Effect.Effect<void, E, R>,
  ) =>
    Effect.forEach(
      items,
      (item) =>
        body(item).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Cannot relay to a run", cause).pipe(
              Effect.annotateLogs({ runId: item.id }),
            ),
          ),
        ),
      { discard: true },
    );

  const startChildRuns = Effect.fn("RunRelay.startChildRuns")(function* () {
    const requests = yield* sql`
      SELECT child.parent_id AS "parentId", child.name, child.request_id AS "requestId",
        child.workflow, child.input, child.again, parent.workflow AS source,
        parent.api_keys AS "apiKeys"
      FROM child_runs child JOIN runs parent ON parent.id = child.parent_id
      WHERE child.run_id IS NULL AND child.refusal IS NULL
        AND parent.ended_at IS NULL AND NOT parent.cancel_requested
      ORDER BY child.requested_at, child.name
    `.pipe(Effect.flatMap((rows) => decodeRequests(rows)));

    yield* forEachRun(
      requests.map((request) => ({ ...request, id: request.parentId })),
      Effect.fnUntraced(function* ({ parentId, name, ...submission }) {
        const answer = yield* runs.submitChild(submission, parentId).pipe(
          Effect.map(({ run }) => ({ runId: run.id, refusal: null })),
          Effect.catchTags({
            UnknownWorkflow: ({ workflow }) =>
              refused(`No workflow with the name ${workflow} is deployed`),
            InvalidInput: ({ reason }) => refused(reason),
            BundleFailed: ({ reason }) => refused(reason),
          }),
        );

        yield* Effect.gen(function* () {
          yield* sql`
          UPDATE child_runs SET run_id = ${answer.runId}, refusal = ${answer.refusal}
          WHERE parent_id = ${parentId} AND name = ${name}
        `;
          yield* insertEvent(
            parentId,
            answer.refusal === null
              ? { _tag: "ChildRunStarted", name, run: answer.runId }
              : { _tag: "ChildRunRefused", name, reason: answer.refusal },
          );
        }).pipe(sql.withTransaction);
      }),
    );
  });

  const cancelChildRuns = Effect.fn("RunRelay.cancelChildRuns")(function* () {
    const children = yield* sql`
      SELECT run.id, run.workflow
      FROM runs run JOIN runs parent ON parent.id = run.parent_id
      WHERE run.ended_at IS NULL AND NOT run.cancel_requested
        AND (parent.ended_at IS NOT NULL OR parent.cancel_requested)
    `.pipe(Effect.flatMap((rows) => decodeRuns(rows)));

    yield* forEachRun(children, ({ id }) =>
      runs.cancel(id).pipe(Effect.catchTag("RunEnded", () => Effect.void)),
    );
  });

  /** The finalizers of a parent run last, so its cancel waits for its child runs. */
  const sendCancels = Effect.fn("RunRelay.sendCancels")(function* () {
    const cancelled = yield* sql`
      SELECT id, workflow FROM runs run
      WHERE cancel_requested AND NOT cancel_sent AND ended_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM runs WHERE parent_id = run.id AND ended_at IS NULL)
    `.pipe(Effect.flatMap((rows) => decodeRuns(rows)));

    yield* forEachRun(
      cancelled,
      Effect.fnUntraced(function* (run) {
        yield* sendCancel(run);
        yield* sql`UPDATE runs SET cancel_sent = true WHERE id = ${run.id}`;
      }),
    );
  });

  const sendChildEnds = Effect.fn("RunRelay.sendChildEnds")(function* () {
    const waits = yield* sql`
      SELECT parent.id, parent.workflow, wait.name AS "check"
      FROM child_run_waits wait JOIN runs parent ON parent.id = wait.parent_id
      WHERE NOT wait.is_signalled
        AND parent.ended_at IS NULL AND NOT parent.cancel_requested
        AND EXISTS (
          SELECT 1 FROM child_runs child LEFT JOIN runs run ON run.id = child.run_id
          WHERE child.parent_id = parent.id
            AND wait.runs @> to_jsonb(child.name)
            AND (child.refusal IS NOT NULL OR run.ended_at IS NOT NULL)
        )
    `.pipe(Effect.flatMap((rows) => decodeWaits(rows)));

    yield* forEachRun(
      waits,
      Effect.fnUntraced(function* ({ check, ...run }) {
        yield* sendChildEnded(run, check);
        yield* sql`
          UPDATE child_run_waits SET is_signalled = true
          WHERE parent_id = ${run.id} AND name = ${check}
        `;
      }),
    );
  });

  // One after the other, so no child run starts between the check for active ones and the cancel.
  const relayOnce = Effect.gen(function* () {
    yield* startChildRuns();
    yield* cancelChildRuns();
    yield* sendCancels();
    yield* sendChildEnds();
  });

  yield* relayOnce.pipe(
    Effect.catchCause((cause) =>
      Effect.logError("Cannot look for messages to runs", cause),
    ),
    Effect.repeat(Schedule.spaced("200 millis")),
    Effect.forkScoped,
  );
});

const refused = (refusal: string) => Effect.succeed({ runId: null, refusal });

export const runRelayLayer = Layer.effectDiscard(relayRuns);
