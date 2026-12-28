/** Saves the code of workflows and decides which version is live. */
import type { BunServices } from "@effect/platform-bun";
import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createHash } from "node:crypto";
import {
  type BundleFailed,
  type Deployment,
  LiveWorkflow,
  WorkflowVersion,
} from "../api.ts";
import { describeBundle } from "../bundle-process.ts";

const decodeLive = Schema.decodeUnknownEffect(Schema.Array(LiveWorkflow));

const versionOf = (code: Uint8Array) =>
  WorkflowVersion.make(createHash("sha256").update(code).digest("hex"));

export class Bundles extends Context.Service<
  Bundles,
  {
    /** Runs that already exist keep their version. */
    deploy(code: string): Effect.Effect<Deployment, BundleFailed>;

    /** Sorted by name. */
    readonly list: Effect.Effect<ReadonlyArray<LiveWorkflow>>;
  }
>()("segno/server/Bundles") {
  static readonly layer = Layer.effect(
    Bundles,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const services = yield* Effect.context<BunServices.BunServices>();

      const makeLive = Effect.fn("Bundles.makeLive")(function* (
        name: LiveWorkflow["name"],
        code: Uint8Array,
      ) {
        const version = versionOf(code);

        yield* sql`
          INSERT INTO bundles (version, code) VALUES (${version}, ${code})
          ON CONFLICT DO NOTHING
        `;
        const changes = yield* sql`
          INSERT INTO workflows (name, version) VALUES (${name}, ${version})
          ON CONFLICT (name) DO UPDATE
            SET version = excluded.version, deployed_at = now()
            WHERE workflows.version <> excluded.version
          RETURNING name
        `;

        return { name, version, changed: changes.length > 0 };
      }, sql.withTransaction);

      return {
        deploy: Effect.fn("Bundles.deploy")(function* (code) {
          const { name } = yield* describeBundle(code).pipe(
            Effect.provide(services),
          );

          return yield* makeLive(name, new TextEncoder().encode(code)).pipe(
            Effect.orDie,
          );
        }),

        list: sql`SELECT name, version FROM workflows ORDER BY name`.pipe(
          Effect.flatMap((rows) => decodeLive(rows)),
          Effect.orDie,
        ),
      };
    }),
  );
}
