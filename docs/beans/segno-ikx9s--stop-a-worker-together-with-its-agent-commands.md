---
# segno-ikx9s
title: Stop a worker together with its agent commands
status: todo
type: task
priority: high
created_at: 2026-12-22T20:11:02Z
updated_at: 2026-12-22T21:18:13Z
parent: segno-5qu7j
---

An agent command can move to its own process group, so killing the group of the worker can leave the command running. Spike 3 shows that a PID namespace stops both. See spikes/workflow-engine/README.md.

- [ ] The server starts each worker in a PID namespace
- [ ] The server starts a new worker for a run only after the old namespace has ended
- [x] Decide what happens on macOS: Segno supports only Linux
- [ ] Do not use --mount-proc, because it fails in a Docker container with the default security profile
