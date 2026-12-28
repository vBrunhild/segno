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
} from "effect";
import { HttpClient } from "effect/http";
import { SqlClient } from "effect/sql";
import {
  CostLimit,
  RequestId,
  type RunId,
  type Submission,
  WorkflowName,
} from "../api.ts";
import { bundleOf, testBundle } from "../testing/bundles.ts";
import { connect } from "../testing/client.ts";
import { startPostgres } from "../testing/postgres.ts";
import { apiLayer, serverLayer } from "./server.ts";

const TOKEN = "a-token-for-the-tests";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  postgres = await startPostgres();
});
afterAll(() => postgres.stop());

const FIX = WorkflowName.make("tests/Fix");
const RESEARCH = WorkflowName.make("tests/Research");

const deploy = Effect.fn("deploy")(function* (code: string) {
  const client = yield* connect(TOKEN);

  return yield* client.workflows.deploy({ payload: { code } });
});

/** Runs a test against a server with its own database, where `Fix` is live. */
async function withServer<A, E>(
  body: Effect.Effect<A, E, HttpClient.HttpClient | SqlClient.SqlClient>,
): Promise<A> {
  const { url } = await postgres.createDatabase();
  const layer = apiLayer({
    token: Redacted.make(TOKEN),
    defaultCostLimit: CostLimit.make(5),
  }).pipe(
    Layer.provide(BunServices.layer),
    Layer.provideMerge(PgClient.layer({ url: Redacted.make(url) })),
    Layer.provideMerge(BunHttpServer.layerTest),
    Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "None")),
  );

  return Effect.runPromise(
    deploy(testBundle("Fix")).pipe(Effect.andThen(body), Effect.provide(layer)),
  );
}

const submission = (changes: Partial<Submission> = {}): Submission => ({
  requestId: RequestId.make(crypto.randomUUID()),
  workflow: FIX,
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
        workflow: FIX,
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

      expect(yield* reject({ workflow: RESEARCH })).toMatchObject({
        _tag: "UnknownWorkflow",
        workflow: RESEARCH,
      });

      expect(yield* reject({ input: { issue: "one" } })).toMatchObject({
        _tag: "InvalidInput",
        workflow: FIX,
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
    Effect.scoped(Layer.build(serverLayer)).pipe(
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
      yield* deploy(testBundle("Research"));
      const usual = yield* client.runs.submit({ payload: submission() });
      const expensive = yield* client.runs.submit({
        payload: submission({
          workflow: RESEARCH,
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

test("a repeated request returns its run after a deploy that refuses the input", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      const payload = submission();
      const { run } = yield* client.runs.submit({ payload });

      yield* deploy(
        bundleOf(`{
          name: "Fix",
          description: "Has another input",
          input: Schema.Struct({ url: Schema.String }),
          output: Schema.Void,
          sameWork: ({ url }) => url,
          run: () => Effect.void,
        }`),
      );

      expect(yield* client.runs.submit({ payload })).toEqual({
        run,
        created: false,
      });

      const refused = yield* client.runs
        .submit({ payload: submission() })
        .pipe(Effect.flip);
      expect(refused).toMatchObject({ _tag: "InvalidInput", workflow: FIX });
      expect(yield* client.runs.list()).toHaveLength(1);
    }),
  ));

test("a workflow that throws for an input starts no run", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      yield* deploy(
        bundleOf(`{
          name: "Fix",
          description: "Cannot name its work",
          input: Schema.Struct({ issue: Schema.Finite }),
          output: Schema.Void,
          sameWork: () => { throw new Error("no key") },
          run: () => Effect.void,
        }`),
      );

      const error = yield* client.runs
        .submit({ payload: submission() })
        .pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "BundleFailed",
        reason: expect.stringContaining("no key"),
      });
      expect(yield* client.runs.list()).toEqual([]);
    }),
  ));
