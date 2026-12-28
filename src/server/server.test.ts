import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  ConfigProvider,
  Effect,
  Exit,
  Layer,
  Redacted,
  References,
  Schema,
} from "effect";
import { HttpClient } from "effect/http";
import { SqlClient } from "effect/sql";
import { CostLimit, RequestId, type RunId, type Submission } from "../api.ts";
import { makeRegistry } from "../registry.ts";
import { connect } from "../testing/client.ts";
import { startPostgres } from "../testing/postgres.ts";
import { defineWorkflow } from "../workflow.ts";
import { apiLayer, serverLayer } from "./server.ts";

const TOKEN = "a-token-for-the-tests";

const registry = makeRegistry([
  defineWorkflow({
    name: "Fix",
    description: "Fixes an issue",
    input: Schema.Struct({ issue: Schema.Finite }),
    output: Schema.Void,
    sameWork: ({ issue }) => String(issue),
    run: () => Effect.void,
  }),
  defineWorkflow({
    name: "Research",
    description: "Researches a topic",
    input: Schema.Struct({ topic: Schema.String }),
    output: Schema.Void,
    sameWork: ({ topic }) => topic,
    costLimit: 20,
    run: () => Effect.void,
  }),
]);

let postgres: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  postgres = await startPostgres();
});
afterAll(() => postgres.stop());

/** Runs a test against a server with its own empty database. */
async function withServer<A, E>(
  body: Effect.Effect<A, E, HttpClient.HttpClient | SqlClient.SqlClient>,
): Promise<A> {
  const { url } = await postgres.createDatabase();
  const layer = apiLayer({
    registry,
    token: Redacted.make(TOKEN),
    defaultCostLimit: CostLimit.make(5),
  }).pipe(
    Layer.provide(BunServices.layer),
    Layer.provideMerge(PgClient.layer({ url: Redacted.make(url) })),
    Layer.provideMerge(BunHttpServer.layerTest),
    Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "None")),
  );

  return Effect.runPromise(Effect.provide(body, layer));
}

const submission = (changes: Partial<Submission> = {}): Submission => ({
  requestId: RequestId.make(crypto.randomUUID()),
  workflow: "Fix",
  source: "test",
  input: { issue: 1 },
  again: false,
  ...changes,
});

const setStatus = (id: RunId, status: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const endedAt = ["succeeded", "failed", "cancelled"].includes(status)
      ? new Date()
      : null;

    yield* sql`UPDATE runs SET status = ${status}, ended_at = ${endedAt} WHERE id = ${id}`;
  });

test("a submitted task becomes a queued run", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);

      const { run, created } = yield* client.runs.submit({
        payload: submission(),
      });

      expect(created).toBe(true);
      expect(run).toMatchObject({
        workflow: "Fix",
        attempt: 1,
        status: "queued",
        input: { issue: 1 },
      });

      expect(yield* client.runs.get({ params: { id: run.id } })).toEqual(run);
      const { input: _, result: _1, failure: _2, ...summary } = run;
      expect(yield* client.runs.list()).toEqual([summary]);
    }),
  ));

test("the list has runs in progress first and no inputs or results", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      const submit = (issue: number) =>
        client.runs
          .submit({ payload: submission({ input: { issue } }) })
          .pipe(Effect.map(({ run }) => run.id));

      const waiting = yield* submit(1);
      const newer = yield* submit(2);
      const succeeded = yield* submit(3);
      yield* setStatus(waiting, "suspended");
      yield* setStatus(succeeded, "succeeded");

      const listed = yield* client.runs.list();
      expect(listed.map(({ id }) => id)).toEqual([newer, waiting, succeeded]);
      expect(listed.map(({ endedAt }) => endedAt === null)).toEqual([
        true,
        true,
        false,
      ]);

      const answer = yield* HttpClient.get("/runs", {
        headers: { authorization: `Bearer ${TOKEN}` },
      }).pipe(Effect.flatMap((response) => response.text));
      expect(answer).not.toMatch(/"(input|result|failure)"/);
    }),
  ));

test("a repeated request returns the same run, even after the run failed", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      const payload = submission();

      const first = yield* client.runs.submit({ payload });

      yield* setStatus(first.run.id, "failed");

      const second = yield* client.runs.submit({ payload });

      expect(second.created).toBe(false);
      expect(second.run.id).toBe(first.run.id);
    }),
  ));

test("tasks for the same work that arrive together start one run", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);

      const results = yield* Effect.all(
        Array.from({ length: 10 }, () =>
          client.runs.submit({ payload: submission() }),
        ),
        { concurrency: "unbounded" },
      );

      expect(results.filter(({ created }) => created)).toHaveLength(1);
      expect(new Set(results.map(({ run }) => run.id)).size).toBe(1);
    }),
  ));

test.each([
  { status: "suspended", again: true, attempt: 1 },
  { status: "failed", again: false, attempt: 2 },
  { status: "cancelled", again: false, attempt: 2 },
  { status: "succeeded", again: false, attempt: 1 },
  { status: "succeeded", again: true, attempt: 2 },
])(
  "after a $status run, again=$again gives attempt $attempt",
  ({ status, again, attempt }) =>
    withServer(
      Effect.gen(function* () {
        const client = yield* connect(TOKEN);

        const first = yield* client.runs.submit({ payload: submission() });

        yield* setStatus(first.run.id, status);

        const second = yield* client.runs.submit({
          payload: submission({ again }),
        });

        expect(second.run.attempt).toBe(attempt);
        expect(second.created).toBe(attempt === 2);
      }),
    ),
);

test("each task has its source, also when it starts no run", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      const sql = yield* SqlClient.SqlClient;

      yield* client.runs.submit({ payload: submission({ source: "cli" }) });
      yield* client.runs.submit({ payload: submission({ source: "gmail" }) });

      expect(
        yield* sql`SELECT source FROM tasks ORDER BY created_at`,
      ).toMatchObject([{ source: "cli" }, { source: "gmail" }]);
      expect(yield* client.runs.list()).toHaveLength(1);
    }),
  ));

test("a task that cannot run is rejected with the reason", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);

      const reject = (changes: Partial<Submission>) =>
        Effect.flip(client.runs.submit({ payload: submission(changes) }));

      expect(yield* reject({ workflow: "Other" })).toMatchObject({
        _tag: "UnknownWorkflow",
        workflow: "Other",
      });

      expect(yield* reject({ input: { issue: "one" } })).toMatchObject({
        _tag: "InvalidInput",
        workflow: "Fix",
        reason: expect.stringContaining("issue"),
      });

      expect(yield* client.runs.list()).toEqual([]);
    }),
  ));

test("a request without the right token is rejected", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect("another-token");

      const error = yield* Effect.flip(client.runs.list());
      expect(error._tag).toBe("Unauthorized");

      const response = yield* HttpClient.get("/runs");
      expect(response.status).toBe(401);
    }),
  ));

async function startError(settings: Record<string, string>): Promise<string> {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(Layer.build(serverLayer(registry, ["false"]))).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown(settings)),
      ),
    ),
  );

  return Exit.isFailure(exit) ? String(exit.cause) : "started";
}

test("the server does not start without a token or without Postgres", async () => {
  const unreachable = "postgres://segno@127.0.0.1:1/segno";

  expect(await startError({ SEGNO_DATABASE_URL: unreachable })).toContain(
    "SEGNO_TOKEN",
  );

  expect(
    await startError({
      SEGNO_TOKEN: TOKEN,
      SEGNO_DATABASE_URL: unreachable,
      SEGNO_PORT: "0",
    }),
  ).toContain("SqlError");
});

test("the server does not start with an invalid image ID", async () => {
  const error = await startError({
    SEGNO_TOKEN: TOKEN,
    SEGNO_DATABASE_URL: "postgres://segno@127.0.0.1:1/segno",
    SEGNO_PORT: "0",
    SEGNO_VM_IMAGES: '{"app":"sha256:abc"}',
  });

  expect(error).toContain("SEGNO_VM_IMAGES");
});

test("a workflow can have its own cost limit", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      const usual = yield* client.runs.submit({ payload: submission() });
      const expensive = yield* client.runs.submit({
        payload: submission({
          workflow: "Research",
          input: { topic: "owls" },
        }),
      });

      expect(usual.run).toMatchObject({
        cost: 0,
        isCostComplete: true,
        costLimit: 5,
      });
      expect(expensive.run).toMatchObject({ costLimit: 20 });
    }),
  ));
