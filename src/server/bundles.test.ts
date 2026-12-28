import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Effect, Layer, Redacted, References } from "effect";
import { HttpClient } from "effect/http";
import { SqlClient } from "effect/sql";
import { createHash } from "node:crypto";
import { CostLimit, WorkflowName } from "../api.ts";
import { makeRegistry } from "../registry.ts";
import { testBundle } from "../testing/bundles.ts";
import { connect } from "../testing/client.ts";
import { startPostgres } from "../testing/postgres.ts";
import { apiLayer } from "./server.ts";

const TOKEN = "a-token-for-the-tests";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  postgres = await startPostgres();
});
afterAll(() => postgres.stop());

async function withServer<A, E>(
  body: Effect.Effect<A, E, HttpClient.HttpClient | SqlClient.SqlClient>,
): Promise<A> {
  const { url } = await postgres.createDatabase();
  const layer = apiLayer({
    registry: makeRegistry([]),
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
