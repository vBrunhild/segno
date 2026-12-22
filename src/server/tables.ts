/** Segno's own tables. Effect creates the tables for steps and signals. */
import { Effect, Layer } from "effect";
import { Migrator, SqlClient } from "effect/sql";

const createRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workflow text NOT NULL,
      work_key text NOT NULL,
      attempt integer NOT NULL,
      status text NOT NULL,
      input json NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (workflow, work_key, attempt)
    )
  `;

  yield* sql`
    CREATE TABLE tasks (
      request_id uuid PRIMARY KEY,
      kind text,
      input json NOT NULL,
      run_id uuid NOT NULL REFERENCES runs (id),
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;
});

export const TablesLayer = Layer.effectDiscard(
  Migrator.make({})({
    loader: Migrator.fromRecord({ "0001_create_runs": createRuns }),
  }),
);
