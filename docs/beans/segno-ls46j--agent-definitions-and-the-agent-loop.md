---
# segno-ls46j
title: Agent definitions and the agent loop
status: todo
type: task
priority: normal
created_at: 2026-12-22T21:04:24Z
updated_at: 2026-12-22T23:18:06Z
parent: segno-x8psi
---

Build `Agent.make` and `ask` on `effect/ai`. See "Agents" in `docs/design.md`. Start from `spikes/effect-stack/agent.ts` in the history, see "Spikes" in `docs/design.md`.

- [ ] Typed output, and a second try when the answer does not match the schema
- [ ] Skills
- [ ] Test with a real provider

## Modules to use

- `Glob` and `IgnoreFile` for file search that respects `.gitignore`.
- `TextDiff` for diffs in approvals.
- `ExecutionPlan` for a fallback model. Not in the first version.
