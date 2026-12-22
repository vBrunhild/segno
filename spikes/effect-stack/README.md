# Spike 4: Effect only

## Question

Can Segno run workflows and agents with only Effect, without pi-durable, pi-agent and pi-ai?

## Why it matters

Spike 3 works, but it joins two systems that both save state: Effect workflows and pi-durable.
That needs our own workflow engine and our own Postgres storage. One system is easier to understand.

## Answer

Yes. Effect's cluster workflow engine keeps the runs in Postgres, and each model reply and tool result is a workflow step.

- A run finishes after a kill before or after each of its 32 writes. No saved step, model reply or tool result happens again.
- A tool that is not marked `Readonly` or `Idempotent` never runs twice. If a worker dies during the tool, the agent gets a message that the tool may have run.
- A waiting or sleeping run needs no process.
- Only one worker works on a run. A worker that loses its lock stops.
- Two bundle versions can have unfinished runs in the same tables at the same time.
- The cost of each reply is saved once, in the same step as the reply. `costIncomplete` marks a reply whose request may have been sent before by a worker that died.

## Files

- `engine.ts`: Effect's engine, set up for one process per run.
- `agent.ts`: the agent loop.
- `workflows.ts`: the workflows and the fake model.
- `worker.ts`: the worker process. With `send` it acts as the server.
- `effect-stack.test.ts`: the checks.

Run them with `nix develop --command bun test spikes/effect-stack`.

## Compared with spikes 1 and 3

| | pi-durable | Effect only |
|---|---|---|
| Our storage and engine code | about 1,600 lines | about 100 lines |
| Agent loop, tools and compaction | included | ours to write |
| Systems that save state | 2 | 1 |

## What we learned

- The run ID must be the shard group of the workflow. Then a worker reads only the messages of its own run.
- The server needs a stub workflow with the same name and shard group before it sends an approval. Without it, the engine saves the approval in the default group. No worker reads it there, and nothing reports an error.
- Effect's own Postgres runner locks do not fit one process per run. They are numbered by position in the list of one runner, so all runs would share one lock. The worker takes its own advisory lock.
- To know if a run still has work, the worker reads `cluster_messages`, a private table of Effect. Check it at each Effect upgrade.

## Limits

- The model is fake. No real provider, streaming, compaction or file tools were tested.
- `effect/workflow`, `effect/cluster` and `effect/ai` are marked unstable. Pin the exact version.
- An Effect upgrade can change the tables while old bundles still have unfinished runs. This was not tested.
- The lock has its own connection, and the writes use other connections. A worker that loses its lock can still write until its process ends. So the server must start a new worker only after the old one has stopped.
- Speed was not measured. Crashes of Postgres or of the machine were not tested.
- An approval that arrives while a worker exits is not tested. The server must check for pending work after each worker exit.
