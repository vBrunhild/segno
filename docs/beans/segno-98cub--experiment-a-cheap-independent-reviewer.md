---
# segno-98cub
title: 'Experiment: a cheap independent reviewer'
status: draft
type: task
priority: normal
created_at: 2026-12-25T02:30:04Z
updated_at: 2026-12-25T02:30:04Z
parent: segno-9vqd5
blocked_by:
    - segno-pfc0c
---

## Hypothesis

A cheap reviewer that sees only the requirements and the diff finds as many real problems as an expensive reviewer.

## Why

Each page has at least one review, and a page can go back twice. We want a lower cost for each accepted page without more accepted mistakes.

## Sources

- [Rethinking Verification in Agent Harnesses](https://arxiv.org/html/2610.34577): a separate, low-cost critic added 5.9 to 9.5 points on Terminal-Bench at 1.13 to 1.25 times the cost, and 3.9 to 6.6 points on SWE-bench at 1.00 to 1.04 times the cost. The full history of the worker did not improve the result consistently and made the critic 29 to 43% more expensive.
- Same source: four critics added 3.1 points over one, at 1.33 times the total cost.
- [Anthropic](https://www.anthropic.com/engineering/harness-design-long-running-apps): agents judge their own work too kindly. A separate reviewer is easier to make strict.

## Experiment

Compare on the same set of finished pages, some with known mistakes:

1. Expensive model, requirements and diff
2. Cheap model, requirements and diff
3. Cheap model, requirements, diff and the history of the worker

Measure found mistakes, false alarms and cost. Then run the best cheap variant in the full workflow.

## Decision rule (proposal)

Use the cheap reviewer if it misses no serious mistake that the expensive one finds, and its false alarms do not cost more than it saves.

## Notes

Test several cheap reviewers in parallel only if one is not good enough.

## Result

Not run yet.
