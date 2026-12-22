---
# segno-wow56
title: Decide how a workflow gets its version
status: completed
type: task
priority: normal
tags:
    - decision
created_at: 2026-12-22T19:04:01Z
updated_at: 2026-12-22T19:18:07Z
---

A run must refuse to continue on a different version, but the design does not say where the version comes from.

- A version that the author sets by hand is simple, but the author can forget to change it.
- A hash of the code detects every change, but it also stops runs after harmless changes. It must include imported code.

## Summary of Changes

Decided and added to `docs/design.md` under "Workflow versions":

- The version is a hash of the built workflow, without comments and whitespace. There is no version set by hand.
- Segno saves the built code. An unfinished run continues on its saved version, as in n8n.
- Checked with Bun 1.4.5: changes of format, comments, quotes and types keep the hash. Changes of logic and of imported project code change it.
