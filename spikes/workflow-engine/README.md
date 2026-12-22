# Spike 3: run Effect workflows on pi-durable

## Question

Can pi-durable be the engine behind `effect/workflow`, so that a run survives a stop at any point?

## Why it matters

Segno workflows use the types of Effect, and pi-durable keeps the agent conversations. If one engine covers both, a run and its conversations stay in one store. If it does not fit, Segno must write its own step API. See "Spike" in [the design](../../docs/design.md).

## Answer

Yes. The engine uses only the public API of pi-durable. One run is one pi-durable task, and each step result is a memo of that task. After a wake, the workflow runs again from the start and saved steps return their result.

| Test                                              | What it proves                                                   |
| ------------------------------------------------- | ---------------------------------------------------------------- |
| Stops the worker while the run waits              | A waiting run needs no process, and a new worker continues it    |
| Survives a kill before and after every commit     | Saved steps never run again, and the agent gets each prompt once |
| Runs finalizers when a waiting run is cancelled   | Finalizers run on cancel, but not while the run waits            |
| Fails a run after five crashes                    | See "What we learned"                                            |
| Sleeps without a worker                           | The worker reports when the run needs a worker again             |
| Ends a run whose approval came before the timeout | An unused timer does not block the end of a run                  |
| Continues a run on its own bundle                 | An old run keeps the old code after the workflow changes         |
| Refuses a second worker, and stops agent commands | See "What we learned"                                            |

## Files

- `engine.ts`: the engine, the `Agents` service and `completeDeferred` for approvals.
- `workflows.ts`: the workflows that the tests use.
- `worker.ts`: the worker process. The model is fake.
- `workflow-engine.test.ts`: the tests. They start a temporary Postgres server and real worker processes.

Run the tests from the root of the repository:

```bash
nix develop --command bun test spikes/workflow-engine
```

## What we learned

- **A process group does not contain agent commands.** pi-durable starts each command in a process group of its own. If the server kills the group of the worker, the command continues. A PID namespace (`unshare --pid --kill-child`) stops both, but only Linux has it. It also works in a Docker container with the default security profile, tested by hand with Docker 6.2.1. There, the `--mount-proc` option fails.
- **pi-durable fails a run after five crashes.** A saved step does not reset its counter, because the run stays in the same task state. Segno must raise `restartLimit` and count crashes without progress itself.
- **A timer must be a child task.** If the run itself sleeps until a time, its other signals expire at that time.
- **A step that was cut off runs again.** Only a saved result stops a repeat.

## Limits

- The server does not exist yet. The tests show how to stop a worker and its commands, not that a server waits for the stop.
- The tests kill workers only before and after commits to Postgres.
- Two steps with the same name in one run share one saved result. The engine does not detect this.
- A finalizer of a cancelled run cannot wait for a signal or an agent.
- Child workflows, and the `poll`, `interrupt` and `resume` operations of Effect, are not supported.
- The workflow modules of Effect are marked unstable. The tests use version 4.2.1.
