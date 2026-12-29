/** What the model requests of one run cost, and the limit of the run. */
import { Context, Effect, Layer, Schema } from "effect";
import { AiError } from "effect/ai";
import { SqlClient } from "effect/sql";
import { DurableDeferred } from "effect/workflow";
import { CostLimit, type ModelName, type RunId } from "../api.ts";
import { ProcessWorker, retryOrStop } from "../process-worker-service.ts";
import { insertEvent } from "../run-events.ts";

/** The server completes it after each change of the limit. */
export const limitChangedSignal = (check: string) =>
  DurableDeferred.make(`cost-limit/${check}`);

export class RunBudget extends Context.Service<
  RunBudget,
  {
    /** If the run is at its limit, a new limit completes the signal of this check. */
    allowsRequest(check: string): Effect.Effect<boolean>;

    /** Each send counts, because a provider can bill a request that gave no reply. */
    record<A extends { readonly cost: number | null }, R>(
      request: { readonly step: string; readonly model: ModelName },
      send: Effect.Effect<A, AiError.AiError, R>,
    ): Effect.Effect<A, AiError.AiError, R>;
  }
>()("segno/agent/RunBudget") {
  static readonly layer = (runId: RunId) =>
    Layer.effect(
      RunBudget,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const worker = yield* ProcessWorker;

        return RunBudget.of({
          allowsRequest: Effect.fn("RunBudget.allowsRequest")(
            function* (check) {
              // The lock makes a new limit wait, so the server always sees the saved check.
              const [{ limit }] = yield* sql`
                SELECT cost_limit AS "limit" FROM runs WHERE id = ${runId} FOR UPDATE
              `.pipe(Effect.flatMap((rows) => decodeLimit(rows)));

              const [{ cost }] = yield* sql`
                SELECT coalesce(sum(cost), 0) AS cost FROM model_requests WHERE run_id = ${runId}
              `.pipe(Effect.flatMap((rows) => decodeCost(rows)));

              if (cost < limit) return true;

              const added = yield* sql`
                INSERT INTO cost_limit_checks (run_id, name) VALUES (${runId}, ${check})
                ON CONFLICT DO NOTHING
                RETURNING name
              `;
              if (added.length > 0)
                yield* insertEvent(runId, {
                  _tag: "CostLimitReached",
                  cost,
                  costLimit: limit,
                });

              return false;
            },
            (check) =>
              check.pipe(
                sql.withTransaction,
                retryOrStop,
                Effect.provideService(ProcessWorker, worker),
                Effect.provideService(SqlClient.SqlClient, sql),
              ),
          ),

          record: Effect.fn("RunBudget.record")(function* (
            { step, model },
            send,
          ) {
            const id = crypto.randomUUID();
            yield* sql`
              INSERT INTO model_requests (id, run_id, step, model)
              VALUES (${id}, ${runId}, ${step}, ${model})
              ON CONFLICT DO NOTHING
            `.pipe(retryOrStop, Effect.provideService(ProcessWorker, worker));

            const saveCost = (cost: number | null) =>
              sql`UPDATE model_requests SET cost = ${cost} WHERE id = ${id}`.pipe(
                retryOrStop,
                Effect.provideService(ProcessWorker, worker),
              );

            return yield* send.pipe(
              Effect.tap(({ cost }) => saveCost(cost)),
              Effect.tapError(({ reason }) =>
                isFree(reason) ? saveCost(0) : Effect.void,
              ),
            );
          }),
        });
      }),
    );
}

const decodeLimit = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ limit: CostLimit })]),
);

const decodeCost = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ cost: Schema.Finite })]),
);

/** The provider refused the request before a model read it. */
const isFree = ({ _tag }: AiError.AiErrorReason) =>
  _tag === "RateLimitError" ||
  _tag === "QuotaExhaustedError" ||
  _tag === "AuthenticationError" ||
  _tag === "InvalidRequestError";
