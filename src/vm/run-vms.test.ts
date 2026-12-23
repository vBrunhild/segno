import { BunServices } from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunId } from "../api.ts";
import { TablesLayer } from "../server/tables.ts";
import { startPostgres } from "../testing/postgres.ts";
import { refusal, startFakeVmd } from "../testing/vmd.ts";
import { RunVms } from "./run-vms.ts";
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

/** The service refuses each start, because only its requests matter here. */
async function withVmd<A, E>(
  body: (
    start: (
      images: Record<string, ImageId>,
      vm?: { readonly run?: RunId; readonly name?: string },
    ) => Effect.Effect<string, never, SqlClient.SqlClient>,
    requests: ReadonlyArray<unknown>,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
) {
  const directory = mkdtempSync(join(tmpdir(), "vm-"));
  const vmd = startFakeVmd({ directory });
  const { url } = await postgres.createDatabase();

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const id of [RUN, OTHER_RUN])
          yield* sql`
            INSERT INTO runs (id, workflow, work_key, attempt, status, input)
            VALUES (${id}, 'w', ${id}, 1, 'running', '{}')
          `;

        yield* body((images, { run = RUN, name = "main" } = {}) => {
          vmd.nextAnswers.push(refusal("vm_limit_reached"));

          return Effect.gen(function* () {
            const vms = yield* RunVms;
            const error = yield* vms
              .start({ name, image: "app" })
              .pipe(Effect.flip);

            return error._tag;
          }).pipe(
            Effect.scoped,
            Effect.orDie,
            Effect.provide(
              RunVms.layer(run, { socket: vmd.socket, images }).pipe(
                Layer.provide(BunServices.layer),
              ),
            ),
          );
        }, vmd.requests);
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
    rmSync(directory, { recursive: true });
  }
}

test("a VM keeps its image when the settings change", () =>
  withVmd((start, requests) =>
    Effect.gen(function* () {
      yield* start({ app: OLD });
      yield* start({ app: NEW });
      yield* start({});
      yield* start({ app: NEW }, { name: "other" });
      yield* start({ app: NEW }, { run: OTHER_RUN });

      expect(requests).toMatchObject([
        { image: OLD },
        { image: OLD },
        { image: OLD },
        { image: NEW },
        { image: NEW },
      ]);
    }),
  ));

test("an image that the settings do not name is refused", () =>
  withVmd((start, requests) =>
    Effect.gen(function* () {
      expect(yield* start({ other: OLD })).toBe("ImageNotConfigured");
      expect(requests).toEqual([]);
    }),
  ));
