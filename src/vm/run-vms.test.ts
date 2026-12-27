import { BunServices } from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Deferred, Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunId } from "../api.ts";
import { ProcessWorker, ProcessWorkerId } from "../process-worker-service.ts";
import { TablesLayer } from "../server/tables.ts";
import { startGuestProgram } from "../testing/guest.ts";
import { startPostgres } from "../testing/postgres.ts";
import { refusal, startFakeVmd } from "../testing/vmd.ts";
import { RunVms } from "./run-vms.ts";
import type { VmSettings } from "./settings.ts";
import { ImageId } from "./vmd.ts";

const OLD = ImageId.make(`sha256:${"a".repeat(64)}`);
const NEW = ImageId.make(`sha256:${"b".repeat(64)}`);
const RUN = RunId.make(crypto.randomUUID());
const OTHER_RUN = RunId.make(crypto.randomUUID());

let postgres: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  postgres = await startPostgres();
});
afterAll(() => postgres.stop());

/** Runs a test with a fake service, a guest program and two runs in the database. */
async function withVmd<A, E>(
  body: (
    vmd: ReturnType<typeof startFakeVmd>,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
) {
  const directory = mkdtempSync(join(tmpdir(), "vm-"));
  const program = startGuestProgram(directory);
  const vmd = startFakeVmd({ directory, guestSocket: program.socket });
  const { url } = await postgres.createDatabase();

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const id of [RUN, OTHER_RUN])
          yield* sql`
            INSERT INTO runs (id, workflow, work_key, attempt, status, input, cost_limit)
            VALUES (${id}, 'w', ${id}, 1, 'running', '{}', 5)
          `;

        yield* body(vmd);
      }).pipe(
        Effect.provide(
          TablesLayer.pipe(
            Layer.provideMerge(PgClient.layer({ url: Redacted.make(url) })),
          ),
        ),
      ),
    );
  } finally {
    vmd.close();
    await program.stop();
    rmSync(directory, { recursive: true });
  }
}

const vmsLayer = (
  run: RunId,
  settings: VmSettings,
  stop: Effect.Effect<never> = Effect.die("The worker stopped"),
) =>
  RunVms.layer(run, settings).pipe(
    Layer.provide(
      Layer.succeed(ProcessWorker, {
        id: ProcessWorkerId.make("worker-1"),
        stop,
      }),
    ),
    Layer.provide(BunServices.layer),
  );

/** The service refuses the start, for tests in which only its requests matter. */
const refusedStart = (
  vmd: ReturnType<typeof startFakeVmd>,
  images: Record<string, ImageId>,
  { run = RUN, name = "main" } = {},
) => {
  vmd.nextAnswers.push(refusal("vm_limit_reached"));

  return Effect.gen(function* () {
    const vms = yield* RunVms;
    const error = yield* vms.start({ name, image: "app" }).pipe(Effect.flip);

    return error._tag;
  }).pipe(
    Effect.scoped,
    Effect.orDie,
    Effect.provide(vmsLayer(run, { socket: vmd.socket, images })),
  );
};

test("a VM keeps its image when the settings change", () =>
  withVmd((vmd) =>
    Effect.gen(function* () {
      yield* refusedStart(vmd, { app: OLD });
      yield* refusedStart(vmd, { app: NEW });
      yield* refusedStart(vmd, {});
      yield* refusedStart(vmd, { app: NEW }, { name: "other" });
      yield* refusedStart(vmd, { app: NEW }, { run: OTHER_RUN });

      expect(vmd.requests).toMatchObject([
        { image: OLD },
        { image: OLD },
        { image: OLD },
        { image: NEW },
        { image: NEW },
      ]);
    }),
  ));

test("an image that the settings do not name is refused", () =>
  withVmd((vmd) =>
    Effect.gen(function* () {
      expect(yield* refusedStart(vmd, { other: OLD })).toBe(
        "ImageNotConfigured",
      );
      expect(vmd.requests).toEqual([]);
    }),
  ));

test("the worker stops only when a VM stops before its scope closes", () =>
  withVmd((vmd) =>
    Effect.gen(function* () {
      const stopped = yield* Deferred.make<void>();
      const stop = Deferred.succeed(stopped, undefined).pipe(
        Effect.andThen(Effect.never),
      );

      yield* Effect.gen(function* () {
        const vms = yield* RunVms;
        const start = vms.start({ name: "main", image: "app" });

        yield* Effect.scoped(start);
        yield* Effect.sleep("300 millis");
        expect(yield* Deferred.isDone(stopped)).toBe(false);

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* start;
            vmd.running.get(`${RUN}-main`)?.();

            yield* Deferred.await(stopped).pipe(Effect.timeout("2 seconds"));
          }),
        );
      }).pipe(
        Effect.provide(
          vmsLayer(RUN, { socket: vmd.socket, images: { app: OLD } }, stop),
        ),
      );
    }),
  ));
