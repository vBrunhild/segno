---
# segno-0ev01
title: Save workflow code with each run
status: draft
type: feature
priority: normal
created_at: 2026-12-22T19:18:07Z
updated_at: 2026-12-22T23:18:06Z
parent: segno-ub3ly
blocked_by:
    - segno-98hb0
---

Build each workflow into a full bundle, save it under its hash, and continue each run on its bundle. See "Workflow versions" in `docs/design.md`.

Decided: agent prompts and tools are part of the bundle. The workflow names the model of each conversation, so the model is part of the bundle too.

- [x] Save the Bun version with each bundle, and show both versions on a run when the worker uses another one
- [x] Stop a run with a clear reason when its bundle cannot run
- [ ] Delete a bundle when no run or resource needs it
- [x] Add a test for the hash: changes of format keep it, changes of logic change it
