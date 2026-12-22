---
# segno-6xz5p
title: Clean up the first version and delete the spikes
status: in-progress
type: task
priority: normal
created_at: 2026-12-22T22:37:50Z
updated_at: 2026-12-22T22:41:00Z
parent: segno-5qu7j
---

Findings of the cleanup review of the first version, then the removal of the spikes.

Fixes:

- [x] A cancelled run shows a readable reason, not the interrupt text of Effect
- [x] Log the error when a worker loses its lock, the exit code of a crashed worker, and the run ID when supervision fails
- [x] Write the table prefix once in src/engine.ts
- [x] Decode the crash counter and the lock row with Schema
- [x] Use implementWorkflow in the example of docs/design.md

Optional improvements:

- [x] One readLog helper for the tests
- [x] Remove the unused storage default in src/engine.ts, and the cast and the null default in src/workflow.ts
- [x] Write the row decoding in src/server/runs.ts once
- [x] Add a RequestId brand and use the file path in the key of Authorization
- [x] Delete the repeated sentence in segno-068qn
- [x] Remove the missing index.ts from package.json

Afterwards, in one commit:

- [ ] Delete spikes/ and the pi packages, and update what refers to them
