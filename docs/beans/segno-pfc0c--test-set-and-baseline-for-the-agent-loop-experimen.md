---
# segno-pfc0c
title: Test set and baseline for the agent loop experiments
status: draft
type: task
priority: normal
created_at: 2026-12-25T02:30:03Z
updated_at: 2026-12-25T02:30:03Z
parent: segno-9vqd5
blocked_by:
    - segno-7ztr6
---

## Purpose

This is not an experiment. All experiments compare their result with this baseline.

## Why

- Results of published benchmarks can differ for our models and tasks.
- Two runs of the same task can differ. Without repeated runs, chance can look like an improvement.
- The turn limit experiment needs the distribution of turns.

## Work

- [ ] Pick tasks from public repositories that are already solved, with easy and hard ones
- [ ] Start each task from the commit before its solution, without access to the finished result
- [ ] Decide what counts as success. Proposal: the validation passes and one fixed reviewer, the same for all experiments, accepts the result
- [ ] Decide the number of tasks and runs. Use the spread of the first runs
- [ ] Agree on the budget with the user
- [ ] Run the baseline
- [ ] Record for each run: success, cost, time, turns, review rounds, and input, output and cached tokens
