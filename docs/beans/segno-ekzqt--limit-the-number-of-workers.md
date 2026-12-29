---
# segno-ekzqt
title: Limit the number of workers
status: completed
type: task
priority: normal
created_at: 2026-12-22T23:18:05Z
updated_at: 2026-12-22T23:41:15Z
parent: segno-3kyrb
---

The default is 3, see "Concurrency" in `docs/design.md`.

- [x] Other runs wait in a queue, the oldest first
- [x] A suspended run does not count
- [x] Test with more runs than places
