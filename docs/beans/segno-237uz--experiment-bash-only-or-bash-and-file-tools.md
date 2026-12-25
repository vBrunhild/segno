---
# segno-237uz
title: 'Experiment: bash only, or bash and file tools'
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

Our worker model solves tasks as well with `bash` alone as with `bash` and file tools, at a lower cost.

## Why

Fewer tools mean less code to build and secure, a shorter prompt, and fewer turns when one command does several operations.

## Sources

- [An Empirical Study of Harness Design](https://arxiv.org/html/2609.20804): models that are good with bash worked well with bash alone, at a much lower cost. Weaker models needed the file tools.
- Against: [Beyond the Model](https://arxiv.org/html/2609.32459): file tools were one of the most consistent improvements. They added 4.57 points on ProgramBench for Qwen3.7-Max.

## Experiment

Compare on the test set:

1. `bash` only
2. `bash` and the file tools

Measure success, cost, turns, failed edits and the size of tool results.

## Decision rule (proposal)

Keep only `bash` if it is not worse in success and costs less.

## Notes

- The order is open. `segno-qavp1` plans the file tools before the first page. If the first version has only `bash`, this experiment decides if we build the file tools at all.
- `bash` cannot be limited to `read` access by a tool check. The sandbox must enforce it.

## Result

Not run yet.
