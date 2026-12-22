---
# segno-fcu4j
title: Decide the default retention, cost and concurrency limits
status: completed
type: task
priority: normal
tags:
    - decision
created_at: 2026-12-22T19:04:00Z
updated_at: 2026-12-22T19:36:33Z
---

Open question 2 in `docs/design.md`.

Proposal: keep workspaces for 7 days, work on 3 runs at a time, and set the cost limit after we measure real runs.

## Summary of Changes

Decided: $5 for each run, 3 workers, and 7 days for workspaces of failed or cancelled runs. Added to `docs/design.md`.
