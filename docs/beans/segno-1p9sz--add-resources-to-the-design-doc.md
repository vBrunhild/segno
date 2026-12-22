---
# segno-1p9sz
title: Add resources to the design doc
status: completed
type: task
priority: high
created_at: 2026-12-22T19:04:00Z
updated_at: 2026-12-22T19:36:33Z
---

Write the agreed resource design into `docs/design.md`.

## Summary of Changes

- Added the Resources section: typed definition, separate layer, saved handle, stable key, cleanup and retention.
- The server decides when to release a resource. A worker with the original bundle does the release. This replaces the plan to register resources separately in the server.
- Listed locks and containers as later resources.
