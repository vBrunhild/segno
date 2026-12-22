/** The tables that hold the pi-durable state of all runs. A new layout gets a new schema, so old bundles keep theirs. */
import type { SQL } from "bun";

export async function createRunTables(sql: SQL): Promise<void> {
  await sql.unsafe(`
		CREATE SCHEMA runs_v1;

		CREATE TABLE runs_v1.storages (
			run_id text PRIMARY KEY,
			next_id bigint NOT NULL,
			next_seq bigint NOT NULL
		);

		-- One ID belongs to one record type in a run.
		CREATE TABLE runs_v1.record_ids (
			run_id text NOT NULL,
			id bigint NOT NULL,
			record_type text NOT NULL,
			PRIMARY KEY (run_id, id)
		);

		-- Records use json, not jsonb: jsonb rejects null characters and changes the order of keys.
		CREATE TABLE runs_v1.conversations (
			run_id text NOT NULL,
			id bigint NOT NULL,
			parent_id bigint,
			parent_at bigint,
			owner_conversation_id bigint,
			owner_task_id bigint,
			record json NOT NULL,
			PRIMARY KEY (run_id, id)
		);

		CREATE TABLE runs_v1.entries (
			run_id text NOT NULL,
			id bigint NOT NULL,
			conversation_id bigint NOT NULL,
			head bigint,
			commit_seq bigint NOT NULL,
			record json NOT NULL,
			PRIMARY KEY (run_id, id)
		);
		CREATE INDEX ON runs_v1.entries (run_id, conversation_id, id);
		CREATE INDEX ON runs_v1.entries (run_id, conversation_id, id) WHERE head IS NOT NULL;

		CREATE TABLE runs_v1.tasks (
			run_id text NOT NULL,
			id bigint NOT NULL,
			conversation_id bigint NOT NULL,
			kind text NOT NULL,
			status text NOT NULL,
			abort_requested boolean NOT NULL,
			background boolean NOT NULL,
			record json NOT NULL,
			PRIMARY KEY (run_id, id)
		);
		CREATE INDEX ON runs_v1.tasks (run_id, status, id);
		CREATE INDEX ON runs_v1.tasks (run_id, conversation_id, id);

		CREATE TABLE runs_v1.submissions (
			run_id text NOT NULL,
			id bigint NOT NULL,
			conversation_id bigint NOT NULL,
			request_id text,
			status text NOT NULL,
			record json NOT NULL,
			PRIMARY KEY (run_id, id)
		);
		CREATE INDEX ON runs_v1.submissions (run_id, conversation_id, id);
		CREATE INDEX ON runs_v1.submissions (run_id, status, id);

		-- key is not indexed: a B-tree index refuses long values.
		CREATE TABLE runs_v1.documents (
			run_id text NOT NULL,
			id bigint NOT NULL,
			kind text NOT NULL,
			key text,
			scope_kind text NOT NULL,
			owner_id bigint NOT NULL,
			created_at bigint NOT NULL,
			retired_at bigint,
			record json NOT NULL,
			PRIMARY KEY (run_id, id)
		);
		CREATE INDEX ON runs_v1.documents (run_id, scope_kind, owner_id, kind, id);

		CREATE TABLE runs_v1.document_revisions (
			run_id text NOT NULL,
			document_id bigint NOT NULL,
			seq bigint NOT NULL,
			kind text NOT NULL,
			version bigint NOT NULL,
			content json NOT NULL,
			PRIMARY KEY (run_id, document_id, seq)
		);
	`);
}
