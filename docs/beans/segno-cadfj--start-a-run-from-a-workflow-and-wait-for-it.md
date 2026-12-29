---
# segno-cadfj
title: Start a run from a workflow and wait for it
status: completed
type: feature
created_at: 2026-12-22T23:41:15Z
updated_at: 2026-12-22T23:41:15Z
parent: segno-3kyrb
---

- [x] The new run records its parent
- [x] The parent needs no process while it waits
- [x] Wait until any child run ends
- [x] Cancel stops the child runs before the finalizers of the parent
- [x] The worker limit does not count a waiting parent
