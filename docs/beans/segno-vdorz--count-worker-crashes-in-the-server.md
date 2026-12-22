---
# segno-vdorz
title: Count worker crashes in the server
status: todo
type: task
priority: normal
created_at: 2026-12-22T20:11:02Z
updated_at: 2026-12-22T21:04:24Z
---

Effect does not count crashes, so a run that always kills its worker would restart forever.

- [ ] The server counts crashes since the last saved step and fails the run after five
