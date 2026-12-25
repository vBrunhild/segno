---
# segno-9vqd5
title: Experiments with the agent loop
status: draft
type: epic
priority: normal
created_at: 2026-12-25T02:30:02Z
updated_at: 2026-12-25T02:30:02Z
---

Test published improvements of agent loops on our own work before we adopt them. The loop itself stays simple: call the model, run its tools, repeat.

These experiments do not block stage 1.

## Rules

- Change one thing at a time and keep the rest of the setup fixed.
- Write the decision rule before the first run. The rules in these beans are proposals.
- Record the result in the bean, also when the hypothesis is wrong.
- Agree on a budget with the user before a paid run.

## Limits of the sources

The numbers come from other models and benchmarks. Many sources are preprints. They were read in excerpts in December 2026, not in full. Read the method section of a source before you build its experiment.

## Considered and not planned

| Architecture | Reason | Source |
| --- | --- | --- |
| A model decides the order of the steps | Similar accuracy, but up to 3.5 times more tokens than code that decides. It had slightly more successful runs. | [COBOL migration](https://arxiv.org/html/2605.09894v1) |
| Planner, workers and judge | Made for very large projects. A workflow can already split the work. | [Cursor](https://cursor.com/blog/scaling-agents) |
| Agents that start agents recursively | The measured gain is on very long inputs. | [Recursive Agent Harnesses](https://arxiv.org/html/2606.13643) |
| Ask the agent to check its own work again before it stops | An independent reviewer gave a better balance of accuracy and cost. | [Rethinking Verification](https://arxiv.org/html/2610.34577) |
