---
# segno-exbrq
title: 'Spike 4: Effect-only stack for runs and agents'
status: completed
type: task
priority: normal
created_at: 2026-12-22T20:55:38Z
updated_at: 2026-12-22T21:03:32Z
---

Find out if Segno can use only Effect: `effect/workflow` with `ClusterWorkflowEngine` on Postgres, and `effect/ai` for agents. This would replace pi-durable, pi-agent and pi-ai.

Reuse the FixIssue workflow and the kill tests of spike 3 (segno-98hb0). Use a fake model.

- [x] No saved step, model reply or tool result is repeated after a crash
- [x] A tool marked unsafe is not silently run again after a crash
- [x] A waiting run needs no process, and a new worker continues it
- [x] Two bundle versions can have unfinished runs at the same time
- [x] A second worker cannot work on the same run
- [x] The cost of each model reply is saved exactly once
- [x] Write the README with the answer and a comparison with pi-durable

If the engine does not fit one process per run, try a smaller Postgres engine before going back to pi-durable.


## Summary of Changes

Effect only works. A run survives a kill before and after each of its 32 writes, with about 100 lines of engine setup in place of about 1,600 lines for pi-durable. The code, the checks and the limits are in `spikes/effect-stack/`.

Found on the way: a server that sends an approval needs a stub workflow with the shard group of the run. Without it, the approval is lost and nothing reports an error.
