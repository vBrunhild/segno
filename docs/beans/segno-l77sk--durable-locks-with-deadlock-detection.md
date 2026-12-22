---
# segno-l77sk
title: Durable locks with deadlock detection
status: draft
type: feature
priority: low
created_at: 2026-12-22T19:04:01Z
updated_at: 2026-12-22T19:04:01Z
blocked_by:
    - segno-ms5tz
---

Later work. `Lock.using(name, body)` coordinates Segno runs only. Other programs do not respect it.

Decided: a run keeps its lock while it waits for a person.

- [ ] Save the lock as a record in the database
- [ ] Suspend a run while the lock is taken
- [ ] Add an optional timeout with a typed `LockTimeout` error
- [ ] Detect a cycle of waiting runs and fail the newest request with a typed `Deadlock` error
- [ ] Show who holds each lock and which runs it blocks
