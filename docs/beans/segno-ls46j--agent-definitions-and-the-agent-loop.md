---
# segno-ls46j
title: Agent definitions and the agent loop
status: todo
type: task
priority: normal
created_at: 2026-12-22T21:04:24Z
updated_at: 2026-12-22T21:54:57Z
parent: segno-5qu7j
---

Build `Agent.make` and `ask` on `effect/ai`. See "Agents" in `docs/design.md`. Start from `spikes/effect-stack/agent.ts` in the history, see "Spikes" in `docs/design.md`.

- [ ] Typed output, and a second try when the answer does not match the schema
- [ ] Skills
- [ ] File tools and `bash`, by access `read` or `full`
- [ ] Reject paths outside the directory, also through symbolic links
- [ ] Compaction for long conversations
- [ ] Test with a real provider

## Modules to use

- `Glob` and `IgnoreFile` for file search that respects `.gitignore`.
- `TextDiff` for diffs in approvals.
- `ExecutionPlan` for a fallback model. Not in the first version.
