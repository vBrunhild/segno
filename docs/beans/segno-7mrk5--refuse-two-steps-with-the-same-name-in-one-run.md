---
# segno-7mrk5
title: Refuse two steps with the same name in one run
status: completed
type: task
priority: normal
created_at: 2026-12-22T20:11:03Z
updated_at: 2026-12-22T23:41:15Z
parent: segno-3kyrb
---

The second step silently gets the saved result of the first one, for example in a loop. The step API must fail with a clear error instead.

Done in `src/used-names.ts`, also for approvals and for requests to agents. A second approval with the same name passed without the user before.
