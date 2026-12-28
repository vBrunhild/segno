import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import { Effect, Layer, Redacted } from "effect";
import { HttpRouter } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { createHash, timingSafeEqual } from "node:crypto";
import { Api, Authorization, type CostLimit, Unauthorized } from "../api.ts";
import type { Registry } from "../registry.ts";
import { boardLayer } from "./board.ts";
import { Bundles } from "./bundles.ts";
import { Runs } from "./runs.ts";
import { Settings } from "./settings.ts";
import { TablesLayer } from "./tables.ts";
import { processWorkersLayer } from "./process-workers.ts";
import { vmCleanupLayer } from "./vm-cleanup.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest();

const authorizationLayer = (token: Redacted.Redacted) => {
  const expected = sha256(Redacted.value(token));

  return Layer.succeed(Authorization, {
    bearer: (handler, { credential }) =>
      timingSafeEqual(sha256(Redacted.value(credential)), expected)
        ? handler
        : Effect.fail(new Unauthorized()),
  });
};

const RunsHandlers = HttpApiBuilder.group(
  Api,
  "runs",
  Effect.fn(function* (handlers) {
    const runs = yield* Runs;

    return handlers.handleAll({
      submit: ({ payload }) => runs.submit(payload),
      list: () => runs.list,
      get: ({ params }) => runs.get(params.id),
      events: ({ params, query }) => runs.events(params.id, query.after ?? 0),
      conversation: ({ params, query }) =>
        runs.conversation(params.id, query.agent, query.ask),
      approve: ({ params, payload }) =>
        runs.approve(params.id, payload.approval),
      setCostLimit: ({ params, payload }) =>
        runs.setCostLimit(params.id, payload.costLimit),
      cancel: ({ params }) => runs.cancel(params.id),
    });
  }),
);

const WorkflowsHandlers = HttpApiBuilder.group(
  Api,
  "workflows",
  Effect.fn(function* (handlers) {
    const bundles = yield* Bundles;

    return handlers.handleAll({
      deploy: ({ payload }) => bundles.deploy(payload.code),
      list: () => bundles.list,
    });
  }),
);

/** The API without an HTTP server and a database, so tests can choose both. */
export const apiLayer = (options: {
  readonly registry: Registry;
  readonly token: Redacted.Redacted;
  readonly defaultCostLimit: CostLimit;
}) =>
  HttpRouter.serve(
    HttpApiBuilder.layer(Api).pipe(
      Layer.provide(RunsHandlers),
      Layer.provide(WorkflowsHandlers),
      Layer.provide(authorizationLayer(options.token)),
      Layer.merge(boardLayer),
    ),
  ).pipe(
    Layer.provide(Runs.layer(options.registry, options.defaultCostLimit)),
    Layer.provide(Bundles.layer),
    Layer.provide(TablesLayer),
  );

/** The complete server. It fails to start without a token or without Postgres. */
export const serverLayer = (
  registry: Registry,
  processWorkerCommand: ReadonlyArray<string>,
) =>
  Layer.unwrap(
    Effect.map(
      Settings,
      ({ token, databaseUrl, hostname, port, costLimit, vms, models }) =>
        processWorkersLayer({
          command: processWorkerCommand,
          databaseUrl,
          vms,
          models,
        }).pipe(
          Layer.merge(vmCleanupLayer(vms.socket)),
          Layer.provideMerge(
            apiLayer({ registry, token, defaultCostLimit: costLimit }),
          ),
          Layer.provide(BunServices.layer),
          Layer.provide(PgClient.layer({ url: databaseUrl })),
          Layer.provide(BunHttpServer.layer({ hostname, port })),
        ),
    ),
  );
