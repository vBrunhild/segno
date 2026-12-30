---
# segno-r7cwk
title: Control a run from the board and the CLI
status: completed
type: feature
created_at: 2026-12-30T04:20:00Z
updated_at: 2026-12-30T04:20:00Z
---

The owner can pause, resume, drain, cancel and stop a run. The CLI has the group `segno run`.

- [x] A pause lets the current work end, also in the child runs, and survives a restart of the server
- [x] A drain asks the workflow to start no new work. Only a workflow that calls `isDrainRequested` supports it
- [x] A stop interrupts the current step, does not repeat it, and runs the finalizers
- [x] Buttons on the board. Drain, cancel and stop ask for a confirmation
- [x] `MigrateQueue` supports the drain, which replaces its pause file

`segno cancel` is now `segno run cancel`.
