/** Segno's own tables. Effect creates the tables for steps and signals. */
import { Effect, Layer } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { engineTablesLayer } from "../engine.ts";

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

const addWorkers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE runs
      ADD COLUMN result json,
      ADD COLUMN failure text,
      ADD COLUMN cancel_requested boolean NOT NULL DEFAULT false,
      ADD COLUMN crashes integer NOT NULL DEFAULT 0,
      ADD COLUMN saved_steps integer NOT NULL DEFAULT 0
  `;

  yield* sql`
    CREATE TABLE approvals (
      run_id uuid NOT NULL REFERENCES runs (id),
      name text NOT NULL,
      requested_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (run_id, name)
    )
  `;
});

const addVirtualMachines = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE virtual_machines (
      run_id uuid NOT NULL REFERENCES runs (id),
      name text NOT NULL,
      image text NOT NULL,
      PRIMARY KEY (run_id, name)
    )
  `;
});

export const TablesLayer = Layer.effectDiscard(
  Migrator.make({})({
    loader: Migrator.fromRecord({
      "0001_create_runs": createRuns,
      "0002_add_workers": addWorkers,
      "0003_add_virtual_machines": addVirtualMachines,
    }),
  }),
).pipe(Layer.merge(engineTablesLayer));
