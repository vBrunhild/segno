---
# segno-vqbii
title: 'Experiment: a turn limit that can grow once'
status: draft
type: task
priority: normal
created_at: 2026-12-25T02:30:05Z
updated_at: 2026-12-25T02:30:05Z
parent: segno-9vqd5
blocked_by:
    - segno-pfc0c
---

## Hypothesis

A low turn limit with one extension costs less than one high limit and solves as many tasks.

## Why

A worker that is stuck uses turns until its limit. We want to spend less on such runs and still give hard tasks enough turns.

## Sources

- [More with Less](https://dl.acm.org/doi/10.1145/3744916.3773250): a limit at the 75th percentile of the baseline cut cost by 24 to 68% with little loss. A limit that grows once cut a further 12 to 24%, with equal or better success.
- Same source: a limit at the 25th percentile without an extension lost many tasks.
- [BAGEN](https://arxiv.org/html/2606.00198): models that say when a task is impossible saved 28 to 64% of the tokens of failed runs, but lost 1.6 to 4.2 points of success.

## Experiment

Take the limits from the turns in the baseline. Compare:

1. Fixed limit at the 75th percentile
2. Limit at the 50th percentile that grows once to the 75th

Tell the agent how many turns are left. Measure success, cost, and how many runs use the extension.

## Decision rule (proposal)

Adopt the growing limit if it is cheaper and does not solve fewer tasks, beyond the spread of the baseline.

## Notes

Do not let the agent stop because it predicts a failure. That is a separate experiment.

## Result

Not run yet.
