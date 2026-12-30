import {
  BunHttpClient,
  BunHttpServer,
  BunServices,
} from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import { ConfigProvider, Effect, Layer, Redacted } from "effect";
import { HttpRouter } from "effect/http";
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api";
import { createHash, timingSafeEqual } from "node:crypto";
import { Api, Authorization, type CostLimit, Unauthorized } from "../api.ts";
import { readApiKeys, type ReadApiKeys } from "./api-keys.ts";
import { boardLayer } from "./board.ts";
import { Bundles } from "./bundles.ts";
import { modelPricesLayer } from "./model-prices.ts";
import { runRelayLayer } from "./run-relay.ts";
import { Runs } from "./runs.ts";
import { Settings } from "./settings.ts";
import { SignInCodes } from "./sign-in-codes.ts";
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
      try: ({ payload }) => runs.try(payload),
      list: () => runs.list,
      get: ({ params }) => runs.get(params.id),
      events: ({ params, query }) => runs.events(params.id, query.after ?? 0),
      conversation: ({ params, query }) =>
        runs.conversation(params.id, query.agent, query.ask),
      approve: ({ params, payload }) =>
        runs.approve(params.id, payload.approval),
      setCostLimit: ({ params, payload }) =>
        runs.setCostLimit(params.id, payload.costLimit),
      pause: ({ params }) => runs.pause(params.id),
      resume: ({ params }) => runs.resume(params.id),
      drain: ({ params }) => runs.drain(params.id),
      cancel: ({ params }) => runs.cancel(params.id),
      stop: ({ params }) => runs.stop(params.id),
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

const boardHandlers = (token: Redacted.Redacted) =>
  HttpApiBuilder.group(
    Api,
    "board",
    Effect.fn(function* (handlers) {
      const codes = yield* SignInCodes;

      return handlers.handleAll({
        createCode: () => Effect.map(codes.create, (code) => ({ code })),
        signIn: Effect.fn(function* ({ payload }) {
          if (!(yield* codes.use(payload.code)))
            return yield* new Unauthorized();

          return HttpApiSchema.withHeaders({
            body: { token: Redacted.value(token) },
            headers: { "cache-control": "no-store" as const },
          });
        }),
      });
    }),
  ).pipe(Layer.provide(SignInCodes.layer));

/** The API and its relay without an HTTP server and a database, so tests can choose both. */
export const apiLayer = (options: {
  readonly token: Redacted.Redacted;
  readonly defaultCostLimit: CostLimit;
  readonly readApiKeys: ReadApiKeys;
}) =>
  HttpRouter.serve(
    HttpApiBuilder.layer(Api).pipe(
      Layer.provide(boardHandlers(options.token)),
      Layer.provide(RunsHandlers),
      Layer.provide(WorkflowsHandlers),
      Layer.provide(authorizationLayer(options.token)),
      Layer.merge(boardLayer),
    ),
  ).pipe(
    Layer.merge(runRelayLayer),
    Layer.provide(Runs.layer(options)),
    Layer.provide(Bundles.layer),
    Layer.provide(TablesLayer),
  );

/** The complete server. It fails to start without a token or without Postgres. */
export const serverLayer = Layer.unwrap(
  Effect.gen(function* () {
    const {
      token,
      databaseUrl,
      hostname,
      port,
      costLimit,
      maxActiveRuns,
      vms,
    } = yield* Settings;
    const apiKeys = readApiKeys(yield* ConfigProvider.ConfigProvider);

    return processWorkersLayer({
      databaseUrl,
      maxActiveRuns,
      vms,
      readApiKeys: apiKeys,
    }).pipe(
      Layer.merge(vmCleanupLayer(vms.socket)),
      Layer.merge(modelPricesLayer.pipe(Layer.provide(BunHttpClient.layer))),
      Layer.provideMerge(
        apiLayer({
          token,
          defaultCostLimit: costLimit,
          readApiKeys: apiKeys,
        }),
      ),
      Layer.provide(BunServices.layer),
      Layer.provide(PgClient.layer({ url: databaseUrl })),
      Layer.provide(BunHttpServer.layer({ hostname, port })),
    );
  }),
);
