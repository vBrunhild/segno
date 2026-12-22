---
# segno-068qn
title: Run finalizers when a run fails after five crashes
status: draft
type: task
created_at: 2026-12-22T22:07:08Z
updated_at: 2026-12-22T22:07:08Z
---

The server marks the run as failed without a worker, so its finalizers do not run. The same holds for cleanup in finalizers. Decide this together with durable resources (segno-ms5tz).
