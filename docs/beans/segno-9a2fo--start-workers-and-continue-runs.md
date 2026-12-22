---
# segno-9a2fo
title: Start workers and continue runs
status: completed
type: task
priority: normal
created_at: 2026-12-22T21:18:13Z
updated_at: 2026-12-22T22:07:08Z
parent: segno-5qu7j
blocked_by:
    - segno-duefa
---

- [x] The server starts a worker for a run that can continue
- [x] A suspended run has no worker
- [x] An approval starts a new worker
- [x] Kill test with steps that run at the same time, because spike 4 tested only steps in sequence

## Modules to use

- `FiberMap`: one supervising fiber per run ID.
- `ChildProcess`: start the worker, with `forceKillAfter`.
- `SqlSchema`: check database rows against a schema.
- Do not use `PersistedQueue` for runs. It ignores an offer while the same entry is processed, so an approval that arrives while the worker exits can be lost. Its lock also expires while the old worker can still be alive.


## Summary of Changes

`src/server/workers.ts` starts one process per run that can continue. `src/worker.ts` is the program of a worker, and `src/workflow.ts` has `implementWorkflow` and `waitForApproval`. The kill test stops a worker before and after each write, with three steps at the same time. The server polls each 200 ms and does not use `LISTEN/NOTIFY` yet.
