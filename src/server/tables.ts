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

const addEndOfRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const hasEnded = sql.literal(
    "status IN ('succeeded', 'failed', 'cancelled')",
  );

  yield* sql`ALTER TABLE runs ADD COLUMN ended_at timestamptz`;
  yield* sql`UPDATE runs SET ended_at = now() WHERE ${hasEnded}`;
  yield* sql`
    ALTER TABLE runs
      ADD CONSTRAINT ended_at_matches_status CHECK ((${hasEnded}) = (ended_at IS NOT NULL))
  `;
});

const addCosts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE runs ADD COLUMN cost_limit double precision NOT NULL DEFAULT 5`;
  yield* sql`ALTER TABLE runs ALTER COLUMN cost_limit DROP DEFAULT`;

  // The cost is null until it is known.
  yield* sql`
    CREATE TABLE model_requests (
      id uuid PRIMARY KEY,
      run_id uuid NOT NULL REFERENCES runs (id),
      step text NOT NULL,
      cost double precision,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`CREATE INDEX model_requests_run ON model_requests (run_id)`;

  yield* sql`
    CREATE TABLE cost_limit_checks (
      run_id uuid NOT NULL REFERENCES runs (id),
      name text NOT NULL,
      PRIMARY KEY (run_id, name)
    )
  `;
});

const addRunEvents = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE runs ADD COLUMN event_count integer NOT NULL DEFAULT 0`;

  yield* sql`
    CREATE TABLE run_events (
      run_id uuid NOT NULL REFERENCES runs (id),
      number integer NOT NULL,
      event json NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (run_id, number)
    )
  `;
});

const addGivenApprovals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE approvals ADD COLUMN given_at timestamptz`;
});

const replaceKindWithSource = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE tasks
      DROP COLUMN kind,
      ADD COLUMN source text NOT NULL DEFAULT 'unknown'
  `;
  yield* sql`ALTER TABLE tasks ALTER COLUMN source DROP DEFAULT`;
});

const addBundles = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE bundles (
      version text PRIMARY KEY,
      code bytea NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;

  yield* sql`
    CREATE TABLE workflows (
      name text PRIMARY KEY,
      version text NOT NULL REFERENCES bundles (version),
      deployed_at timestamptz NOT NULL DEFAULT now()
    )
  `;
});

const addVersionToRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE runs ADD COLUMN version text REFERENCES bundles (version)`;
});

const allowRunsWithoutWorkKey = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE runs ALTER COLUMN work_key DROP NOT NULL`;
});

const addChildRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE runs
      ADD COLUMN parent_id uuid REFERENCES runs (id),
      ADD COLUMN cancel_sent boolean NOT NULL DEFAULT false
  `;
  yield* sql`CREATE INDEX runs_parent ON runs (parent_id)`;

  // The server fills run_id or refusal.
  yield* sql`
    CREATE TABLE child_runs (
      parent_id uuid NOT NULL REFERENCES runs (id),
      name text NOT NULL,
      request_id uuid NOT NULL DEFAULT gen_random_uuid(),
      workflow text NOT NULL,
      input json NOT NULL,
      again boolean NOT NULL,
      requested_at timestamptz NOT NULL DEFAULT now(),
      run_id uuid REFERENCES runs (id),
      refusal text,
      PRIMARY KEY (parent_id, name),
      CHECK (run_id IS NULL OR refusal IS NULL)
    )
  `;

  yield* sql`
    CREATE TABLE child_run_waits (
      parent_id uuid NOT NULL REFERENCES runs (id),
      name text NOT NULL,
      runs jsonb NOT NULL,
      is_signalled boolean NOT NULL DEFAULT false,
      PRIMARY KEY (parent_id, name)
    )
  `;
});

const addApiKeys = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Only the names of the keys.
  yield* sql`ALTER TABLE runs ADD COLUMN api_keys jsonb NOT NULL DEFAULT '{}'`;

  // Null for a request from an earlier version of Segno.
  yield* sql`ALTER TABLE model_requests ADD COLUMN model text`;
});

const addModelPrices = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE model_prices (
      model text PRIMARY KEY,
      price json NOT NULL,
      saved_at timestamptz NOT NULL DEFAULT now()
    )
  `;
});

const addWidgets = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE widgets (
      run_id uuid NOT NULL REFERENCES runs (id),
      name text NOT NULL,
      widget json NOT NULL,
      shown integer NOT NULL,
      first_shown_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (run_id, name)
    )
  `;
});

const addRunControls = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE runs
      ADD COLUMN is_paused boolean NOT NULL DEFAULT false,
      ADD COLUMN can_drain boolean NOT NULL DEFAULT false,
      ADD COLUMN drain_requested boolean NOT NULL DEFAULT false,
      ADD COLUMN stop_requested boolean NOT NULL DEFAULT false,
      ADD COLUMN stop_sent boolean NOT NULL DEFAULT false
  `;
});

export const TablesLayer = Layer.effectDiscard(
  Migrator.make({})({
    loader: Migrator.fromRecord({
      "0001_create_runs": createRuns,
      "0002_add_workers": addWorkers,
      "0003_add_virtual_machines": addVirtualMachines,
      "0004_add_end_of_runs": addEndOfRuns,
      "0005_add_costs": addCosts,
      "0006_add_run_events": addRunEvents,
      "0007_add_given_approvals": addGivenApprovals,
      "0008_replace_kind_with_source": replaceKindWithSource,
      "0009_add_bundles": addBundles,
      "0010_add_version_to_runs": addVersionToRuns,
      "0011_allow_runs_without_work_key": allowRunsWithoutWorkKey,
      "0012_add_child_runs": addChildRuns,
      "0013_add_api_keys": addApiKeys,
      "0014_add_model_prices": addModelPrices,
      "0015_add_widgets": addWidgets,
      "0016_add_run_controls": addRunControls,
    }),
  }),
).pipe(Layer.merge(engineTablesLayer));
