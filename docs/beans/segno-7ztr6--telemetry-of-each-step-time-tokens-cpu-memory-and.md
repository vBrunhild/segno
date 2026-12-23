---
# segno-7ztr6
title: 'Telemetry of each step: time, tokens, CPU, memory and disk'
status: todo
type: feature
created_at: 2026-12-23T03:54:33Z
updated_at: 2026-12-23T03:54:33Z
parent: segno-3kyrb
blocked_by:
    - segno-ina4g
---

See "Telemetry" in `docs/roadmap.md`. Record from the first real run, because a past run cannot be measured again.

- [ ] Time of each step, with waiting time separate
- [ ] Tokens of each model reply: input, output, cache reads, cache writes, and the model
- [ ] CPU, peak memory and disk of each command, measured by the guest program
- [ ] CPU, memory and disk of each VM, read from its control group on the host
- [ ] CPU and memory of each worker
- [ ] Keep the numbers of each attempt of a repeated step
- [ ] Totals for a run in the API and on the live board
- [ ] Measure what the recording itself costs
