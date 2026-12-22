---
# segno-98hb0
title: 'Spike 3: Effect WorkflowEngine on pi-durable'
status: completed
type: task
priority: high
created_at: 2026-12-22T19:04:00Z
updated_at: 2026-12-22T20:11:03Z
blocked_by:
    - segno-pu65z
    - segno-mnsvl
---

Prove that `effect/workflow` fits pi-durable. See the Spike section in `docs/design.md`. The code is throwaway. Keep the tests.

- [x] A step with a saved result never runs again
- [x] The agent gets each prompt once
- [x] The worker exits while the run waits for an approval, and a new worker continues the run
- [x] A run continues on its bundle after the workflow source changes
- [x] A second worker for the same run cannot write
- [x] Find out how to stop an old worker and its child processes (the server part is a separate bean)
- [x] Workflow finalizers do not run on suspension
- [x] Find out if finalizers run when a suspended run is cancelled
- [x] The engine uses only the public API of pi-durable

## Summary of Changes

Effect workflows run on pi-durable with only its public API. Workers were killed before and after every commit, and no saved step ran again. Finalizers run when a waiting run is cancelled. The spike also found that a process group does not contain agent commands, and that pi-durable fails a run after five crashes. See spikes/workflow-engine/README.md.
