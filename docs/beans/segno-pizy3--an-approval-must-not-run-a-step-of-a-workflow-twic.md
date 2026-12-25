---
# segno-pizy3
title: An approval must not run a step of a workflow twice
status: todo
type: bug
priority: high
created_at: 2026-12-25T17:56:02Z
updated_at: 2026-12-25T17:56:02Z
parent: segno-3kyrb
---

An approval interrupts the body of the workflow and replays it. A step of the workflow that runs in another branch of `Effect.all` at that moment is interrupted and runs again. The steps of an agent are protected with `Effect.uninterruptible`, see `src/agent/agent.ts`. Plain `Activity.make` steps are not.

## Tasks

- [ ] Decide how a workflow author gets the same protection, for example a `step` function in `src/workflow.ts` that Segno exports in place of `Activity.make`.
- [ ] Test it with an approval during such a step.
- [ ] Keep a VM open until its running steps end. If a workflow starts `ask` with `Effect.forkChild` and an approval arrives during `bash`, the body closes its VM first, and the run fails. Nothing runs twice.
- [ ] Correct guarantee 2 in `docs/design.md`.
