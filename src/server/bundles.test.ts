import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  ConfigProvider,
  Effect,
  Layer,
  Option,
  Redacted,
  References,
  Schedule,
} from "effect";
import { HttpClient } from "effect/http";
import { SqlClient } from "effect/sql";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CostLimit,
  RequestId,
  type Run,
  type RunId,
  WorkflowName,
} from "../api.ts";
import { buildWorkflow } from "../build-workflow.ts";
import { testBundle } from "../testing/bundles.ts";
import { connect } from "../testing/client.ts";
import { startPostgres } from "../testing/postgres.ts";
import { processWorkersLayer } from "./process-workers.ts";
import { apiLayer } from "./server.ts";

const TOKEN = "a-token-for-the-tests";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let home: string;
beforeAll(async () => {
  postgres = await startPostgres();
  home = await mkdtemp(join(tmpdir(), "segno-bundles-"));
});
afterAll(async () => {
  await postgres.stop();
  await rm(home, { recursive: true, force: true });
});

async function withServer<A, E>(
  body: Effect.Effect<A, E, HttpClient.HttpClient | SqlClient.SqlClient>,
): Promise<A> {
  const { url } = await postgres.createDatabase();
  const databaseUrl = Redacted.make(url);
  const layer = processWorkersLayer({
    databaseUrl,
    vms: { socket: "/nonexistent", images: {} },
    models: { radiusApiKey: Option.none() },
  }).pipe(
    Layer.provideMerge(
      apiLayer({
        token: Redacted.make(TOKEN),
        defaultCostLimit: CostLimit.make(5),
      }),
    ),
    Layer.provide(BunServices.layer),
    Layer.provideMerge(PgClient.layer({ url: databaseUrl })),
    Layer.provideMerge(BunHttpServer.layerTest),
    Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "None")),
  );

  return Effect.runPromise(Effect.provide(body, layer));
}

const APPROVE = WorkflowName.make("tests/Approve");

test("a deploy makes the code live and keeps the earlier versions", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      const sql = yield* SqlClient.SqlClient;
      const deploy = (code: string) =>
        client.workflows.deploy({ payload: { code } });
      const deployedAt = sql`SELECT deployed_at FROM workflows`;

      const code = `${testBundle("Approve")}// é`;
      const first = yield* deploy(code);
      const firstTime = yield* deployedAt;
      expect(first).toMatchObject({ name: APPROVE, changed: true });

      const saved = yield* sql`SELECT version, code FROM bundles`;
      expect(saved).toEqual([
        { version: first.version, code: Buffer.from(code) },
      ]);
      expect(createHash("sha256").update(code).digest("hex")).toBe(
        String(first.version),
      );

      expect(yield* deploy(code)).toEqual({ ...first, changed: false });
      expect(yield* deployedAt).toEqual(firstTime);

      const second = yield* deploy(`${code} changed`);
      expect(second.changed).toBe(true);
      expect(second.version).not.toBe(first.version);
      expect(yield* sql`SELECT version FROM bundles`).toHaveLength(2);

      expect(yield* deploy(code)).toEqual(first);
      expect(yield* client.workflows.list()).toEqual([
        { name: APPROVE, version: first.version },
      ]);
    }),
  ));

test("the list has each live workflow", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      for (const workflow of ["Sleep", "Approve"])
        yield* client.workflows.deploy({
          payload: { code: testBundle(workflow) },
        });

      const live = yield* client.workflows.list();

      expect(live.map(({ name }) => String(name))).toEqual([
        "tests/Approve",
        "tests/Sleep",
      ]);
    }),
  ));

test("code that does not start is not saved", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      const sql = yield* SqlClient.SqlClient;

      const failure = yield* client.workflows
        .deploy({ payload: { code: 'throw new Error("broken")' } })
        .pipe(Effect.flip);

      expect(failure).toMatchObject({
        _tag: "BundleFailed",
        reason: expect.stringContaining("broken"),
      });
      expect(yield* sql`SELECT version FROM bundles`).toEqual([]);
      expect(yield* client.workflows.list()).toEqual([]);
    }),
  ));

test("a deploy without the right token is rejected", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect("a-wrong-token-for-the-tests");
      const payload = { code: testBundle("Approve") };

      const deploy = yield* Effect.flip(client.workflows.deploy({ payload }));
      const list = yield* Effect.flip(client.workflows.list());

      expect(deploy._tag).toBe("Unauthorized");
      expect(list._tag).toBe("Unauthorized");
    }),
  ));

const RELEASE = WorkflowName.make("mine/Release");

const writeRelease = (answer: string) =>
  Effect.promise(() =>
    Bun.write(
      join(home, "segno/repositories/mine/workflows/Release/main.ts"),
      `
        import { Effect, Schema } from "effect";
        import { defineWorkflow, waitForApproval } from "segno";

        export default defineWorkflow({
          name: "Release",
          description: "Waits, then answers",
          input: Schema.Struct({ id: Schema.String }),
          output: Schema.String,
          sameWork: ({ id }) => id,
          run: () => waitForApproval("release").pipe(Effect.as(${JSON.stringify(answer)})),
        });
      `,
    ),
  );

/** Does what `segno deploy` does. */
const deployRelease = Effect.gen(function* () {
  const client = yield* connect(TOKEN);
  const { code } = yield* buildWorkflow(RELEASE).pipe(
    Effect.provide(
      BunServices.layer.pipe(
        Layer.merge(
          ConfigProvider.layerAdd(
            ConfigProvider.fromUnknown({ XDG_DATA_HOME: home }),
            { asPrimary: true },
          ),
        ),
      ),
    ),
  );

  return yield* client.workflows.deploy({ payload: { code } });
});

const submitRelease = Effect.gen(function* () {
  const client = yield* connect(TOKEN);
  const { run } = yield* client.runs.submit({
    payload: {
      requestId: RequestId.make(crypto.randomUUID()),
      workflow: RELEASE,
      source: "test",
      input: { id: crypto.randomUUID() },
      again: false,
    },
  });

  return run.id;
});

const waitFor = Effect.fn("waitFor")(function* (
  id: RunId,
  status: Run["status"],
) {
  const client = yield* connect(TOKEN);

  return yield* client.runs.get({ params: { id } }).pipe(
    Effect.repeat({
      until: (run) => run.status === status,
      schedule: Schedule.spaced("20 millis"),
    }),
    Effect.timeout("20 seconds"),
  );
});

const resultAfterApproval = Effect.fn("resultAfterApproval")(function* (
  id: RunId,
) {
  const client = yield* connect(TOKEN);
  yield* waitFor(id, "suspended");
  yield* client.runs.approve({
    params: { id },
    payload: { approval: "release" },
  });

  return (yield* waitFor(id, "succeeded")).result;
});

test(
  "a run keeps its code, and only a deploy changes the code of new runs",
  () =>
    withServer(
      Effect.gen(function* () {
        yield* writeRelease("old");
        expect(yield* Effect.flip(submitRelease)).toMatchObject({
          _tag: "UnknownWorkflow",
          workflow: RELEASE,
        });

        yield* deployRelease;
        const waiting = yield* submitRelease;
        yield* waitFor(waiting, "suspended");

        yield* writeRelease("new");
        const beforeDeploy = yield* submitRelease;
        yield* deployRelease;
        const afterDeploy = yield* submitRelease;

        expect(yield* resultAfterApproval(waiting)).toBe("old");
        expect(yield* resultAfterApproval(beforeDeploy)).toBe("old");
        expect(yield* resultAfterApproval(afterDeploy)).toBe("new");
      }),
    ),
  60_000,
);
