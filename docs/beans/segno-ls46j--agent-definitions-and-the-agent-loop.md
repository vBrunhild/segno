---
# segno-ls46j
title: Agent definitions, the agent loop and bash
status: completed
type: task
priority: normal
created_at: 2026-12-22T21:04:24Z
updated_at: 2026-12-25T16:21:27Z
parent: segno-3kyrb
---

Build `Agent.make`, `start` and `ask` on `effect/ai`, and the tool `bash`. The section "Agents" in `docs/design.md` has the requirements, and the owner approved it. Also read "Virtual machines" and "Guarantees" there, and `docs/coding.md`.

An earlier version of the loop is in the history: `jj file show -r 950bfa9d spikes/effect-stack/agent.ts`. It lacks most of the rules below.

## Requirements

- [x] An agent definition has instructions, tools, a typed output and a turn limit
- [x] A conversation continues with each `ask`, and answers one `ask` at a time
- [x] The loop ends only with a valid `answer`, and follows the table of replies in "The loop"
- [x] Read-only tools of one reply run in parallel. The results stay in the order of the calls
- [x] `ask` fails with the typed errors in "Failures of an agent", and retries a request as described there
- [x] Each step saves the data in "What a step saves". Prices are not part of this task
- [x] A new worker continues as described in "After a crash". A test kills the worker at each of these points
- [x] `bash` follows the section "`bash`", with the real guest program in a test
- [x] If the VM stops while the worker lives, the worker exits, and the run continues in a new worker
- [x] A workflow names the model of each conversation. There is no default
- [x] Requests go to Radius, as described in "Model providers"
- [x] A workflow chooses the thinking level of each conversation. The default is `medium`
- [x] A workflow chooses the prompt cache of each conversation. The default is `short`. A reply saves the tokens read from the cache and written to it
- [x] A model request and a VM that does not answer have the time limits in the design
- [x] A fake model makes agents testable without a network
- [x] One request to Radius works. The owner starts this test, because it costs money

## Limits of this task

- `Resource` and checkouts do not exist yet (`segno-ms5tz`). `start` therefore takes the VM that `RunVms` started, and a directory in it, in place of `checkout`.
- Prices and the cost limit are `segno-9m5tt`. A reply saves its model, its tokens and the cost that Radius reports.
- The check for two steps with the same name is `segno-7mrk5`.
- No commits with `jj`, no run events, no skills, no compaction, no file tools and no tool for background commands.
- The turn limit is a plain function or value, so an experiment can replace it. No plugin system.

## Sources

- [DeepSeek harness](https://github.com/deepseek-ai/deepseek-harness): cut-off replies and parallel tools, read in `packages/core/agent-loop/src/agent.ts`.
- [Measuring Session State Recovery](https://arxiv.org/html/2612.00477v1): saved messages with tool results recovered each run without loss, when the crash was between two steps.
- [Crab](https://arxiv.org/html/2604.28138): with only the chat and the files, all SWE-bench tasks recovered, but only 28 to 42% of Terminal-Bench tasks. Those often need processes that keep running.

The experiments are in `segno-9vqd5`.
