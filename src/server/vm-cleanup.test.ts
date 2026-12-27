import { PgClient } from "@effect/sql-pg";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunId } from "../api.ts";
import { startPostgres } from "../testing/postgres.ts";
import { refusal, startFakeVmd } from "../testing/vmd.ts";
import { vmIdOf } from "../vm/run-vms.ts";
import { TablesLayer } from "./tables.ts";
import { deleteUnusedDisks } from "./vm-cleanup.ts";

const IMAGE = `sha256:${"a".repeat(64)}`;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  postgres = await startPostgres();
});
afterAll(() => postgres.stop());

async function withVmd<A, E>(
  body: (
    vmd: ReturnType<typeof startFakeVmd>,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
) {
  const directory = mkdtempSync(join(tmpdir(), "vm-"));
  const vmd = startFakeVmd({ directory });
  const { url } = await postgres.createDatabase();

  try {
    await Effect.runPromise(
      body(vmd).pipe(
        Effect.provide(
          TablesLayer.pipe(
            Layer.provideMerge(PgClient.layer({ url: Redacted.make(url) })),
          ),
        ),
      ),
    );
  } finally {
    vmd.close();
    rmSync(directory, { recursive: true });
  }
}

/** Returns the VM ID. */
const addVm = Effect.fn(function* (
  vmd: ReturnType<typeof startFakeVmd>,
  run: { readonly status: string; readonly endedDaysAgo?: number },
) {
  const sql = yield* SqlClient.SqlClient;
  const id = RunId.make(crypto.randomUUID());
  const endedAt =
    run.endedDaysAgo === undefined
      ? null
      : new Date(Date.now() - run.endedDaysAgo * 24 * 60 * 60 * 1000);

  yield* sql`
    INSERT INTO runs (id, workflow, work_key, attempt, status, input, cost_limit, ended_at)
    VALUES (${id}, 'w', ${id}, 1, ${run.status}, '{}', 5, ${endedAt})
  `;
  yield* sql`
    INSERT INTO virtual_machines (run_id, name, image) VALUES (${id}, 'main', ${IMAGE})
  `;

  const vm = vmIdOf(id, "main");
  vmd.imageOfDisks.set(vm, IMAGE);
  return vm;
});

test("disks stay until the run succeeded or the retention is over", () =>
  withVmd((vmd) =>
    Effect.gen(function* () {
      const kept = [
        yield* addVm(vmd, { status: "queued" }),
        yield* addVm(vmd, { status: "running" }),
        yield* addVm(vmd, { status: "suspended" }),
        yield* addVm(vmd, { status: "failed", endedDaysAgo: 6.9 }),
        yield* addVm(vmd, { status: "cancelled", endedDaysAgo: 6.9 }),
      ];
      yield* addVm(vmd, { status: "succeeded", endedDaysAgo: 0 });
      yield* addVm(vmd, { status: "failed", endedDaysAgo: 7.1 });
      yield* addVm(vmd, { status: "cancelled", endedDaysAgo: 7.1 });

      yield* deleteUnusedDisks(vmd.socket);
      expect([...vmd.imageOfDisks.keys()]).toEqual(kept);

      yield* deleteUnusedDisks(vmd.socket);
      expect(vmd.requests).toHaveLength(3);
    }),
  ));

test("a failed delete does not stop the others and is tried again", () =>
  withVmd((vmd) =>
    Effect.gen(function* () {
      yield* addVm(vmd, { status: "succeeded", endedDaysAgo: 0 });
      yield* addVm(vmd, { status: "succeeded", endedDaysAgo: 0 });
      vmd.nextAnswers.push(refusal("internal", { reason: "disk error" }));

      yield* deleteUnusedDisks(vmd.socket);
      expect(vmd.imageOfDisks.size).toBe(1);

      yield* deleteUnusedDisks(vmd.socket);
      expect(vmd.imageOfDisks.size).toBe(0);
    }),
  ));
