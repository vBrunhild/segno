---
# segno-pu65z
title: 'Spike 1: PostgresStorage for pi-durable'
status: todo
type: task
priority: high
created_at: 2026-12-22T19:36:33Z
updated_at: 2026-12-22T19:36:33Z
---

Implement the `Storage` interface of pi-durable on Postgres. See "Run data" in `docs/design.md`. The SQLite storage of pi-durable is the model.

- [ ] Pass `registerStorageConformance` from `@earendil-works/pi-durable/testing`
- [ ] Keep null characters and the key order of records
- [ ] Keep two runs in the same tables separate
- [ ] Refuse writes from a worker that lost its advisory lock
