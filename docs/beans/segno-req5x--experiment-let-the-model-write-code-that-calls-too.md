---
# segno-req5x
title: 'Experiment: let the model write code that calls tools'
status: draft
type: task
priority: deferred
created_at: 2026-12-25T02:30:07Z
updated_at: 2026-12-25T02:30:07Z
parent: segno-9vqd5
blocked_by:
    - segno-2gkks
---

## Hypothesis

For tasks with many similar API calls, a program that calls the tools costs less and makes fewer mistakes than one tool call for each item.

## Why

Each tool result goes back into the context. A program can loop and filter, and return only the answer.

## Sources

- [Pydantic](https://pydantic.dev/articles/why-code-mode-is-the-future): 58% cheaper and 16 points more success on long tasks. With 5 items it cost 21 to 38% more on three of five tasks. The company sells a product with this feature.
- [Production study](https://aclanthology.org/2026.emnlp-industry.78): 77% fewer input tokens and 5.6 points more answered queries across 19 agents. Only the abstract was read.
- [Perplexity](https://www.perplexity.ai/hub/blog/introducing-code-mode-in-the-agent-api?format=full): earlier middle-class models scored lower and cost more with it. Newer ones improved. Only a search excerpt was read.

## Experiment

Pick a real task with many similar MCP or API calls when one exists. Compare direct tool calls with a program, for few and for many items. Measure success, cost and time.

## Decision rule (proposal)

Build it only if a real workflow has such a task and the program is clearly cheaper.

## Notes

- An agent that works on a repository does not need it. `bash` already combines several operations in one call.
- The program must run in the sandbox.
- Decide how a crash in the middle of a program is handled. Its calls are not separate saved steps.

## Result

Not run yet.
