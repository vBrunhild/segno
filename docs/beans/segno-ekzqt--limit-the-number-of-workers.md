---
# segno-ekzqt
title: Limit the number of workers
status: todo
type: task
created_at: 2026-12-22T23:18:05Z
updated_at: 2026-12-22T23:18:05Z
parent: segno-5qu7j
---

The default is 3, see "Concurrency" in `docs/design.md`.

- [ ] Other runs wait in a queue, the oldest first
- [ ] A suspended run does not count
- [ ] Test with more runs than places
