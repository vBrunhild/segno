---
# segno-ikx9s
title: Stop a worker together with its agent commands
status: todo
type: task
priority: high
created_at: 2026-12-22T20:11:02Z
updated_at: 2026-12-22T20:11:02Z
---

pi-durable starts each agent command in its own process group, so killing the group of the worker leaves the command running. Spike 3 shows that a PID namespace stops both. See spikes/workflow-engine/README.md.

- [ ] The server starts each worker in a PID namespace
- [ ] The server starts a new worker for a run only after the old namespace has ended
- [ ] Decide what happens on macOS, which has no PID namespaces
