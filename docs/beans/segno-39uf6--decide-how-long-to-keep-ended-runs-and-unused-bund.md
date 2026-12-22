---
# segno-39uf6
title: Decide how long to keep ended runs and unused bundles
status: draft
type: task
priority: normal
tags:
    - decision
created_at: 2026-12-22T19:36:33Z
updated_at: 2026-12-22T23:18:06Z
parent: segno-ub3ly
---

Open question 2 in `docs/design.md`. A bundle must stay while a run or a resource needs it.

## Note

- `MessageRetention` deletes old completed messages, and saved steps are such messages. Delete whole finished runs instead.
