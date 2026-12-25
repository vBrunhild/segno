---
# segno-ls46j
title: Agent definitions and the agent loop
status: todo
type: task
priority: normal
created_at: 2026-12-22T21:04:24Z
updated_at: 2026-12-25T02:30:19Z
parent: segno-3kyrb
---

Build `Agent.make` and `ask` on `effect/ai`. See "Agents" in `docs/design.md`. Start from `spikes/effect-stack/agent.ts` in the history, see "Spikes" in `docs/design.md`.

- [ ] Typed output, and a second try when the answer does not match the schema
- [ ] Skills
- [ ] Test with a real provider

## Modules to use

- `Glob` and `IgnoreFile` for file search that respects `.gitignore`.
- `TextDiff` for diffs in approvals.
- `ExecutionPlan` for a fallback model. Not in the first version.

## Requirements from the study of other loops

- [ ] A reply that the token limit cuts off is its own case, not the final answer
- [ ] Read-only tools of one reply run in parallel. The results stay in the order of the calls
- [ ] After a restart of the VM, tell the agent that its background processes are gone
- [ ] No tool for background commands in the first version
- [ ] Context shortening and the turn limit are plain functions, so an experiment can replace them. No plugin system

Sources:

- [DeepSeek harness](https://github.com/deepseek-ai/deepseek-harness): cut-off replies and parallel tools, read in `packages/core/agent-loop/src/agent.ts`.
- [Measuring Session State Recovery](https://arxiv.org/html/2612.00477v1): saved messages with tool results recovered each run without loss, when the crash was between two steps.
- [Crab](https://arxiv.org/html/2604.28138): with only the chat and the files, all SWE-bench tasks recovered, but only 28 to 42% of Terminal-Bench tasks. Those often need processes that keep running.

The experiments are in `segno-9vqd5`.
