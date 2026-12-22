---
# segno-vdorz
title: Count worker crashes in the server
status: completed
type: task
priority: normal
created_at: 2026-12-22T20:11:02Z
updated_at: 2026-12-22T22:07:08Z
---

Effect does not count crashes, so a run that always kills its worker would restart forever.

- [x] The server counts crashes since the last saved step and fails the run after five


## Summary of Changes

The `runs` table has the crash count and the number of saved steps at the last crash. The finalizers of a run that fails this way do not run.
