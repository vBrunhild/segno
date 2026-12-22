---
# segno-98hb0
title: 'Spike 3: Effect WorkflowEngine on pi-durable'
status: todo
type: task
priority: high
created_at: 2026-12-22T19:04:00Z
updated_at: 2026-12-22T19:48:09Z
blocked_by:
    - segno-pu65z
    - segno-mnsvl
---

Prove that `effect/workflow` fits pi-durable. See the Spike section in `docs/design.md`. The code is throwaway. Keep the tests.

- [ ] A step with a saved result never runs again
- [ ] The agent gets each prompt once
- [ ] The worker exits while the run waits for an approval, and a new worker continues the run
- [ ] A run continues on its bundle after the workflow source changes
- [ ] A second worker for the same run cannot write
- [ ] A new worker starts only after the old worker and its child processes have stopped
- [ ] Workflow finalizers do not run on suspension
- [ ] Find out if finalizers run when a suspended run is cancelled
- [ ] The engine uses only the public API of pi-durable
