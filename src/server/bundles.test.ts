import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  ConfigProvider,
  Effect,
  Layer,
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
import { bundleOf, testBundle } from "../testing/bundles.ts";
import { connect } from "../client.ts";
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
    maxActiveRuns: 8,
    databaseUrl,
    vms: { socket: "/nonexistent" },
    readApiKeys: Effect.succeed({}),
  }).pipe(
    Layer.provideMerge(
      apiLayer({
        token: Redacted.make(TOKEN),
        defaultCostLimit: CostLimit.make(5),
        readApiKeys: Effect.succeed({}),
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

const GREET = WorkflowName.make("tests/Greet");
const GREET_CODE = bundleOf(`{
  name: "Greet",
  description: "Greets a person",
  input: Schema.Struct({ person: Schema.String }),
  output: Schema.String,
  sameWork: ({ person }) => person,
  run: ({ person }) => Effect.succeed("Hello " + person),
}`);
const ADA = { person: "Ada" };

const newRequest = () => RequestId.make(crypto.randomUUID());

const tryGreet = Effect.fn("tryGreet")(function* (requestId = newRequest()) {
  const client = yield* connect(TOKEN);

  return yield* client.runs.try({
    payload: {
      requestId,
      code: GREET_CODE,
      input: ADA,
      source: "test",
    },
  });
});

const submitGreet = Effect.gen(function* () {
  const client = yield* connect(TOKEN);

  return yield* client.runs.submit({
    payload: {
      requestId: newRequest(),
      workflow: GREET,
      source: "test",
      input: ADA,
      again: false,
    },
  });
});

test(
  "a trial and a live run with the same input are separate",
  () =>
    withServer(
      Effect.gen(function* () {
        const client = yield* connect(TOKEN);

        const trial = yield* tryGreet();
        expect(trial.run).toMatchObject({
          isTrial: true,
          attempt: 1,
        });
        yield* waitFor(trial.run.id, "succeeded");
        expect(
          yield* client.runs.get({ params: { id: trial.run.id } }),
        ).toMatchObject({ result: "Hello Ada" });
        expect(yield* client.workflows.list()).toEqual([]);
        expect((yield* Effect.flip(submitGreet))._tag).toBe("UnknownWorkflow");

        yield* client.workflows.deploy({
          payload: { code: GREET_CODE },
        });
        const live = yield* submitGreet;
        expect(live).toMatchObject({
          created: true,
          run: { isTrial: false, attempt: 1 },
        });
        yield* waitFor(live.run.id, "succeeded");

        const second = yield* tryGreet();
        expect(second).toMatchObject({ created: true, run: { attempt: 1 } });
        expect(yield* submitGreet).toMatchObject({
          created: false,
          run: { id: live.run.id },
        });
        expect(yield* client.runs.list()).toHaveLength(3);
      }),
    ),
  30_000,
);

test("a repeated request for a trial starts one run", () =>
  withServer(
    Effect.gen(function* () {
      const requestId = newRequest();
      const answers = yield* Effect.all(
        [tryGreet(requestId), tryGreet(requestId)],
        { concurrency: "unbounded" },
      );
      const later = yield* tryGreet(requestId);

      const ids = [...answers, later].map(({ run }) => run.id);
      expect(new Set(ids).size).toBe(1);
      expect(answers.filter(({ created }) => created)).toHaveLength(1);
      expect(later.created).toBe(false);
    }),
  ));

test("a trial that cannot start saves no run", () =>
  withServer(
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      const reject = (code: string) =>
        client.runs
          .try({
            payload: {
              requestId: newRequest(),
              code,
              input: { person: 1 },
              source: "test",
            },
          })
          .pipe(Effect.flip);

      expect(yield* reject(GREET_CODE)).toMatchObject({
        _tag: "InvalidInput",
        workflow: GREET,
        reason: expect.stringContaining("person"),
      });
      expect((yield* reject("process.exit(1)"))._tag).toBe("BundleFailed");
      expect(yield* client.runs.list()).toEqual([]);
    }),
  ));
