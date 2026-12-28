/** Saves the code of workflows and decides which version is live. */
import type { BunServices } from "@effect/platform-bun";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createHash } from "node:crypto";
import {
  type BundleFailed,
  type Deployment,
  LiveWorkflow,
  type RunId,
  UnknownWorkflow,
  type WorkflowName,
  WorkflowVersion,
} from "../api.ts";
import { describeBundle } from "../bundle-process.ts";

const decodeLive = Schema.decodeUnknownEffect(Schema.Array(LiveWorkflow));

const SavedBundle = Schema.Struct({
  version: WorkflowVersion,
  code: Schema.Uint8Array,
});
type SavedBundle = typeof SavedBundle.Type;

const decodeBundles = Schema.decodeUnknownEffect(Schema.Array(SavedBundle));

const versionOf = (code: Uint8Array) =>
  WorkflowVersion.make(createHash("sha256").update(code).digest("hex"));

export class Bundles extends Context.Service<
  Bundles,
  {
    /** Runs that already exist keep their version. */
    deploy(code: string): Effect.Effect<Deployment, BundleFailed>;

    /** Does not make the code live. */
    save(code: string): Effect.Effect<WorkflowVersion>;

    /** The version that a new run uses. */
    live(workflow: WorkflowName): Effect.Effect<SavedBundle, UnknownWorkflow>;

    /** Nothing if the code is missing or is not the code that the run started with. */
    codeOfRun(id: RunId): Effect.Effect<Option.Option<Uint8Array>>;

    /** Sorted by name. */
    readonly list: Effect.Effect<ReadonlyArray<LiveWorkflow>>;
  }
>()("segno/server/Bundles") {
  static readonly layer = Layer.effect(
    Bundles,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const services = yield* Effect.context<BunServices.BunServices>();

      const save = Effect.fn("Bundles.save")(function* (code: string) {
        const bytes = new TextEncoder().encode(code);
        const version = versionOf(bytes);

        yield* sql`
          INSERT INTO bundles (version, code) VALUES (${version}, ${bytes})
          ON CONFLICT DO NOTHING
        `;

        return version;
      });

      const makeLive = Effect.fn("Bundles.makeLive")(function* (
        name: LiveWorkflow["name"],
        code: string,
      ) {
        const version = yield* save(code);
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
        save: (code) => Effect.orDie(save(code)),

        deploy: Effect.fn("Bundles.deploy")(function* (code) {
          const { name } = yield* describeBundle(code).pipe(
            Effect.provide(services),
          );

          return yield* makeLive(name, code).pipe(Effect.orDie);
        }),

        live: Effect.fn("Bundles.live")(function* (workflow) {
          const [bundle] = yield* sql`
            SELECT bundles.version, bundles.code
            FROM workflows JOIN bundles ON bundles.version = workflows.version
            WHERE workflows.name = ${workflow}
          `.pipe(
            Effect.flatMap((rows) => decodeBundles(rows)),
            Effect.orDie,
          );

          return bundle ?? (yield* new UnknownWorkflow({ workflow }));
        }),

        codeOfRun: Effect.fn("Bundles.codeOfRun")(function* (id) {
          const [bundle] = yield* sql`
            SELECT bundles.version, bundles.code
            FROM runs JOIN bundles ON bundles.version = runs.version
            WHERE runs.id = ${id}
          `.pipe(
            Effect.flatMap((rows) => decodeBundles(rows)),
            Effect.orDie,
          );

          return bundle !== undefined &&
            versionOf(bundle.code) === bundle.version
            ? Option.some(bundle.code)
            : Option.none();
        }),

        list: sql`SELECT name, version FROM workflows ORDER BY name`.pipe(
          Effect.flatMap((rows) => decodeLive(rows)),
          Effect.orDie,
        ),
      };
    }),
  );
}
