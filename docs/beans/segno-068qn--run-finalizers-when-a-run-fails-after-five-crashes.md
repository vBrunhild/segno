---
# segno-068qn
title: Run finalizers when a run fails after five crashes
status: draft
type: task
priority: normal
created_at: 2026-12-22T22:07:08Z
updated_at: 2026-12-22T23:18:06Z
parent: segno-ub3ly
---

The server marks the run as failed without a worker, so its finalizers do not run. Decide this together with durable resources (segno-ms5tz).
