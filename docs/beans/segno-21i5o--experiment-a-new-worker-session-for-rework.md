---
# segno-21i5o
title: 'Experiment: a new worker session for rework'
status: draft
type: task
priority: normal
created_at: 2026-12-25T02:30:06Z
updated_at: 2026-12-25T02:30:06Z
parent: segno-9vqd5
blocked_by:
    - segno-pfc0c
---

## Hypothesis

A new worker that gets the task, the diff and the review findings fixes a page at a lower cost than the first worker that continues its long conversation, with the same success.

## Why

The first conversation can be long when the review ends. We want cheaper rework, and a worker that does not hold on to a wrong idea.

## Sources

- [Anthropic](https://www.anthropic.com/engineering/harness-design-long-running-apps): new sessions with a written handoff were essential for Sonnet 4.5. They were removed again with Opus 4.5.
- [Measuring Session State Recovery](https://arxiv.org/html/2612.00477v1): some tasks that failed with their history succeeded after a restart without it. In general, a lost history lowered success and used 22 to 25% more tokens.

The evidence is mixed, so this experiment can fail.

## Experiment

Take pages that the reviewer sent back. Start both variants from the same commit and findings:

1. Continue the conversation
2. Start a new worker with the task, the diff and the findings

Measure accepted pages, cost, cached tokens and turns.

## Decision rule (proposal)

Adopt new sessions if they cost less and do not get fewer pages accepted, beyond the spread of the baseline.

## Result

Not run yet.
