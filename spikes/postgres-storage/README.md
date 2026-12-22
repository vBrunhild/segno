# Spike 1: store pi-durable state in Postgres

## Question

Can pi-durable keep the state of a run in Postgres, with only its public `Storage` interface?

## Why it matters

Segno keeps tasks, runs and agent conversations in one Postgres database. pi-durable has no Postgres storage, so Segno must write one. See "Run data" in [the design](../../docs/design.md).

Two workers must also never write to the same run. pi-durable does not lock its storage, so `PostgresStorage` must do it.

## Answer

Yes. `PostgresStorage` passes the storage test suite of pi-durable. The other tests in `storage.test.ts` cover what Segno adds:

| Test | What it proves |
| --- | --- |
| Keeps null characters, lone surrogates and the order of keys | Records come back as they were written |
| Keeps two runs separate | Two runs can use the same record IDs in the same tables |
| Lets one worker open a run at a time | A second worker gets `RunLocked` |
| Refuses reads and writes after the connection with the lock is lost | An old worker cannot write, before or after a new worker takes the run |
| Continues a conversation in a new harness | A new worker sees the messages that an old worker saved |

## Files

- `tables.ts`: creates the `runs_v1` schema.
- `storage.ts`: `PostgresStorage`. It uses one connection for the lock, the reads and the writes, and runs one operation at a time.
- `temporary-postgres.ts`: starts a temporary Postgres server for the tests. Spike 3 uses it too.
- `storage.test.ts`: the tests.

Run the tests from the root of the repository:

```bash
nix develop --command bun test spikes/postgres-storage
```

## What we learned

- `json_to_recordset` fails on a null character inside nested JSON. Records therefore travel as JSON strings, and Postgres casts them to `json`.
- A B-tree index refuses long values. Document keys and request IDs therefore have no index.
- A lost connection ends the storage. The worker must then stop, and the server starts a new one.

## Limits

- Speed was not measured. Each batch of a commit needs several round trips to Postgres.
- The tests use Postgres 18.7, not ParadeDB.
- The temporary server runs with `fsync=off`. The tests do not cover a crash of Postgres or the machine.
- There are no migrations. `createRunTables` expects an empty database.
