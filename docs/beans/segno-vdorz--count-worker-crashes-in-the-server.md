---
# segno-vdorz
title: Count worker crashes in the server
status: todo
type: task
created_at: 2026-12-22T20:11:02Z
updated_at: 2026-12-22T20:11:02Z
---

pi-durable fails a task after five crashes, even if the run saved steps between them. See spikes/workflow-engine/README.md.

- [ ] Raise restartLimit in the worker
- [ ] The server counts crashes since the last saved step and fails the run after five
