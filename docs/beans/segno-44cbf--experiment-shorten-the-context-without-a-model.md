---
# segno-44cbf
title: 'Experiment: shorten the context without a model'
status: draft
type: task
priority: high
created_at: 2026-12-25T02:30:03Z
updated_at: 2026-12-25T02:30:03Z
parent: segno-9vqd5
blocked_by:
    - segno-pfc0c
---

## Hypothesis

If old tool results are shortened by a fixed rule, a worker costs less and solves as many tasks as with the full context.

## Why

A worker can take many turns for each answer, and each turn sends the conversation again. We want lower cost without lost work. A fixed rule also gives the same result in a replay, so it needs no paid model call and no saved step.

## Sources

- [Beyond Token Savings](https://arxiv.org/html/2609.32961v1): placeholders for old tool results mostly kept the success rate on SWE-bench, at 0.71 times the cost. Summaries lost 11 points. The best method differed between models.
- [CliffCompaction](https://arxiv.org/html/2609.26779): keeps short verbatim excerpts and shortens rarely, in large steps, so the prompt cache stays useful. About 21 to 23% cheaper on SWE-bench Verified, with similar success.
- [An Empirical Study of Harness Design](https://arxiv.org/html/2609.20804): placeholders first and a summary only when needed had the lowest cost in 7 of 8 comparisons. The benefit is largest with a small context window.
- [Compact-Bench](https://arxiv.org/html/2610.31710v2): summaries broke 5 to 64% of 22 repairs that succeeded with the full history. The result depended on the model that wrote the summary.
- Against: [Beyond the Model](https://arxiv.org/html/2609.32459): context compression lost 3.9 to 4.9 points on ProgramBench, where early details matter.

## Experiment

Compare on the test set:

1. Full context
2. Placeholders for old tool results
3. CliffCompaction
4. Folds that the agent chooses and summarises (`segno-qavp1`)

Measure success, cost, cached tokens, time, and how often the agent reads the same file again.

## Decision rule (proposal)

Adopt the cheapest method that does not solve fewer tasks than the full context, beyond the spread of the baseline.

## Notes

The fourth method is the design of Segno. This experiment checks if it is better than the fixed rules. It needs a budget that is agreed with the user.

## Result

Not run yet.
