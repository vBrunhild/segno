---
# segno-pu65z
title: 'Spike 1: PostgresStorage for pi-durable'
status: completed
type: task
priority: high
created_at: 2026-12-22T19:36:33Z
updated_at: 2026-12-22T20:00:48Z
---

Implement the `Storage` interface of pi-durable on Postgres. See "Run data" in `docs/design.md`. The SQLite storage of pi-durable is the model.

- [x] Pass `registerStorageConformance` from `@earendil-works/pi-durable/testing`
- [x] Keep null characters and the key order of records
- [x] Keep two runs in the same tables separate
- [x] Refuse writes from a worker that lost its advisory lock

## Summary of Changes

`PostgresStorage` works and passes the storage test suite of pi-durable. The code, the tests and the result are in `spikes/postgres-storage`. The development shell now includes Postgres for the tests.

Not covered: speed, ParadeDB, a crash of Postgres, and migrations.
