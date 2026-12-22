# Segno design

Status: draft. The spike can change this document.

## Problem

Current AI workflow tools rely mostly on an orchestrator agent, that agent is responsible for spawning subagents, handing out their tasks and context, and then handling their output.
However much of that process can be deterministic scripts, saving tokens and making the process more reliable, removing the uncertainty aspect that LLM agents provide.

Segno makes the flow a TypeScript program. You (or an agent) write a workflow as a script, and Segno makes it durable.

## Goals

- Write a workflow as a script that hands work between agents and code.
- Declare the input, output, errors and dependencies of each workflow in its types.
- Continue every run after a crash or a restart.
- Choose the workflow for a task with rules.
- Let each workflow decide where a person must approve.
- Test a workflow with fake agents and fake services.

## Non-goals for the first version

- Support for more than one user.
- Support for operating systems other than Linux.
- Sources other than the CLI, such as GitHub issues.
- Workers on more than one machine. Each worker would then need its own copy of the workspace, with Git commits to move the progress.
- A model that chooses the workflow.
- An agent that writes workflows.
- Custom context compression, such as billion-context. The compaction in pi-durable is enough for short agent conversations.

## Terms

| Term | Meaning |
| --- | --- |
| Source | Where tasks come from. The first source is the CLI. |
| Task | One request for work. It has a kind and a typed input. |
| Router | The rules that choose a workflow for a task. |
| Workflow | A named, versioned TypeScript program with typed input, output and errors. |
| Registry | The list of workflows that the router can choose. |
| Run | One execution of a workflow for one task. |
| Step | One unit of work in a run. Segno saves its result. |
| Agent | A model with instructions and tools that answers one request from a workflow. |
| Approval | A point where a run waits for the decision of a person. |
| Workspace | The directory where a run does its work. Each run has its own. |
| Resource | Something that a run holds and that must be cleaned up, such as a workspace. |
| Bundle | One JavaScript file with a workflow and everything that it imports. |
| Server | The long-lived process that accepts tasks and starts workers. |
| Worker | A process that works on one run. |

pi-durable also has a concept named "task". In this document, "task" always has the meaning above. The other concept is a "pi-durable task".

## Main flow

1. The user submits a task with the CLI. The CLI sends it to the server.
2. If the user named a workflow, Segno uses it. If not, the router chooses one from the task kind. If no rule matches, Segno rejects the task and shows the reason.
3. Segno validates the task input against the input schema of the workflow.
4. Segno saves a new run with the workflow name, the workflow version and the input.
5. When a place is free, the server starts a worker with the bundle of the run.
6. The worker runs the steps and the agents. It saves the result of each step.
7. When the run waits for a person, a lock or a timer, it is suspended and the worker exits. The server starts a new worker when the run can continue.
8. The run ends with a typed result or a typed error. Segno shows it to the user.

## Tasks and routing

A task has two fields:

```ts
{
  kind: "fix-issue",
  input: { repo: "segno", issue: 12 }
}
```

The rules read only `kind`. The input schema of the chosen workflow validates `input`. A task that names its workflow directly does not need a `kind`.

## Workflows

Workflows use Effect and its `effect/workflow` module. The type `Effect<Success, Error, Requirements>` declares the output, the expected errors and the dependencies.

This example shows the intended style. The spike must confirm the exact API.

```ts
const FixIssue = Workflow.make("FixIssue", {
  payload: { repo: Schema.String, issue: Schema.Number },
  success: PullRequest,
  error: Schema.Union([ChecksFailed, ReviewRejected]),
  idempotencyKey: ({ repo, issue }) => `${repo}#${issue}`,
});

const FixIssueLive = FixIssue.toLayer(Effect.fn(function* (input) {
  const workspace = yield* Resource.acquire(Workspace, { repo: input.repo });
  const fix = yield* worker.ask({ workspace, prompt: fixBrief(input) });
  yield* runChecks(workspace);
  yield* reviewer.ask({ workspace, prompt: reviewBrief(fix) });
  yield* approval("open-pull-request");
  return yield* openPullRequest(workspace);
}));
```

Each workflow in the registry has a name, a version, a description and an input schema. A rule maps a task kind to a workflow name. The description is for the user now, and for a model router later.

### Rules for workflow authors

- Do all I/O in a step. This includes reads of the clock and random values.
- Give each step a name that is unique in the run and is the same on each replay.
- Make each step safe to run twice.
- Return expected failures as typed errors. Use a defect only for a bug.

## Runs

### Repeated tasks

The CLI gives each submission a random request ID. The server ignores a request ID that it already received, so a retry after a lost connection is safe.

The workflow name and the idempotency key identify the work. If a run for the same work exists, its state decides what happens:

| Latest run | Result of a new submission |
| --- | --- |
| Active or suspended | Segno returns that run. |
| Failed or cancelled | Segno starts a new run. |
| Succeeded | Segno shows the earlier result. The `--again` flag starts a new run. |

Each new run for the same work gets the next attempt number. The attempt number is part of the execution ID.

### Workflow versions

Segno builds each workflow into a bundle with `Bun.build` and removes comments and whitespace. The version is the SHA-256 hash of the bundle. A change of format, comments or types does not change the version. A change of logic does, also in imported code.

The bundle contains the workflow, the service implementations, the agent prompts and tools, Effect, pi-durable and all other packages. Segno saves it in the database under its hash. A new run uses the current version. An unfinished run continues on its saved version.

Segno also saves the version of Bun that built the bundle. If a worker runs the bundle with another version of Bun, the run shows both versions. The run still continues.

These parts are not in the bundle:

- The model of each agent. It is a setting, so the user can move a run away from a model that fails.
- Secrets. The server gives them to the worker.
- Bun itself. A bundle runs with the installed version.
- External programs and systems, such as Git, container images and remote APIs. They can change during a run.

A fix in a service does not reach unfinished runs. To use the fix, cancel the run and submit the task again.

### Cost limit

The default cost limit is $5 for each run. The settings file can change the default, and a workflow can set its own limit.

Segno checks the limit before each request to a model. When the run reaches the limit, it is suspended. The user then raises the limit or cancels the run. One request can go past the limit.

### Concurrency

By default, 3 workers can work on runs at the same time. The settings file can change this number. Other runs wait in a queue.

A worker stays alive while an agent works, so that run counts toward the limit. A suspended run has no worker and does not count.

Runs can use the same repository, because each run has its own workspace. Their changes can still conflict at merge.

## Resources

A resource still exists after a process stops, so Segno must save it and clean it up. The first version has one resource: the workspace.

This example shows the intended style:

```ts
// Definition: what a workflow imports
class Workspace extends Resource.Service<Workspace>()("workspace", {
  input: Schema.Struct({ repo: Schema.String }),
  handle: Schema.Struct({ path: Schema.String, branch: Schema.String }),
  error: RepoNotFound,
}) {}

// Implementation: a layer that tests can replace
const WorkspaceLive = Workspace.toLayer({
  acquire: ({ repo }, key) => createWorktree(repo, key),
  release: ({ path }) => removeWorktree(path),
});
```

- `Resource.using` releases the resource when a block finishes.
- `Resource.acquire` releases the resource when the run ends.
- Neither function releases the resource when the run is suspended.

### Rules for resources

- The handle is plain data, so another process can release the resource.
- `acquire` gets a stable key. If it runs twice, it finds the existing resource.
- A workflow uses the handle and does not save the path of a workspace itself. Segno can then change how a workspace moves between workers.
- `release` needs only the handle. It succeeds if the resource is already gone.
- Live objects, such as database connections and open files, are not resources. Use them inside one step with the `Scope` of Effect.

### Cleanup

1. Segno saves a record before `acquire` runs, so a crash cannot hide a resource.
2. When the block or the run ends, Segno sets the time of the release.
3. At that time, the server starts a worker with the bundle that created the resource. The worker calls `release`.
4. If `release` fails, Segno tries again. If it still fails, `segno resources` shows the resource as stuck.

A workflow can set the retention when it creates a resource. By default, Segno deletes a workspace after a run succeeds. It keeps the workspace for 7 days after a run fails or is cancelled. The settings file can change the duration.

### Later resources

- Locks between runs. A run keeps its lock while it waits for a person.
- Containers.

## Guarantees

1. Segno never runs a step again after it saves the result of that step.
2. A step can run twice if the worker stops before it saves the result.
3. A restart does not submit the same prompt to an agent twice. A model request that a crash interrupts can run again.
4. A run always uses the bundle that it started with. If that bundle cannot run, the run stops and shows the reason.
5. Only one worker at a time can write the data of a run.
6. The server starts a new worker for a run only after the old worker and its child processes have stopped.
7. A suspended run has no process. Its state is in the database.

## Architecture

The server and the workers are separate processes on one machine. They share one Postgres database.

| Part | Responsibility |
| --- | --- |
| CLI | Sends commands to the server and shows runs |
| Server | Accepts tasks and approvals, chooses the workflow, builds bundles, starts workers, starts cleanup |
| Worker | Runs one bundle: the workflow, its services, its agents, Effect and pi-durable |
| Postgres | Holds tasks, the queue, runs, messages, resource records, bundles, step results and agent conversations |

The user starts the server with `segno serve`. If Postgres is not available, the server does not start. Later sources connect to the server too.

The server has an HTTP API with JSON, built with `effect/http-api`. The CLI uses the typed client from the same definition. HTTP over a port also works when the server runs in a container.

### Engine

The engine implements the `WorkflowEngine` interface of Effect on pi-durable. Each run is one pi-durable task. The engine runs in the worker.

Only the engine and the agents import pi-durable. Workflows use service interfaces, so tests can replace each service with a fake. Workflows define their data with the `Schema` module of Effect.

### Server and workers

The server and the workers communicate through tables. `LISTEN/NOTIFY` only wakes a process earlier. Each process also polls, because Postgres does not keep notifications for a process that is not connected.

Each message has an ID, and the receiver ignores an ID that it already handled. The server saves an approval before it starts a worker, so a crash cannot lose the approval.

These tables are the contract between the server and all saved bundles. Change them only in a compatible way.

### Run data

pi-durable has no Postgres storage. Segno implements its `Storage` interface as `PostgresStorage`.

- Each record is one row with indexed columns and the full record as `json`. The type `jsonb` rejects null characters and changes the order of object keys.
- Each row has a `run_id`. Each run is a separate storage for pi-durable.
- The tables are in a Postgres schema with a layout version, such as `runs_v1`. A new layout gets a new schema, so old bundles keep their tables.
- A worker takes an advisory lock for its run and writes through the same connection. If it loses the connection, it can no longer write.

The lock does not protect the workspace. Each worker therefore runs in its own PID namespace, so the server can stop the worker and its child processes together. A process group is not enough, because pi-durable starts each agent command in a group of its own. PID namespaces exist only on Linux. They work in a Docker container with the default security profile, but only if the worker does not mount its own `/proc`.

pi-durable fails a task after five crashes, even if the run saved a step between them. Segno raises this limit. The server counts the crashes since the last saved step, and fails the run after five.

Segno uses ParadeDB as its Postgres server. The first version uses only standard Postgres features. Search over old conversations can use ParadeDB later.

Segno does not use Redis, because Postgres covers the queue and the notifications.

## Trust

- The user who runs the CLI is trusted and can start any workflow.
- Each HTTP request needs a token. The server does not start without one.
- The server listens on `127.0.0.1` by default. In a container, the settings must change the address. Segno does not encrypt connections, so a remote CLI needs a tunnel or a proxy with TLS.
- Workflows are trusted code. Segno does not sandbox them.
- Agent answers are not trusted. Segno validates each answer against its schema.
- Repository content can contain instructions that attack an agent. Each agent gets only the tools that its role needs.

A source with input from other people, such as GitHub issues, needs an authorization rule before Segno supports it.

## Risks

| Risk | Response |
| --- | --- |
| `effect/workflow` does not fit pi-durable | It fits, see [the spike](../spikes/workflow-engine/README.md). Both APIs can change, so pin exact versions and run the spike tests before an upgrade. |
| A package does not work inside a bundle | Effect and pi-durable work, see [the spike](../spikes/bundle/README.md). Packages with native or WebAssembly files are not tested. |
| `effect/workflow` is unstable and pi-durable is experimental | Pin exact versions. Keep each integration in one folder. |
| `PostgresStorage` breaks when pi-durable changes | Run the storage test suite of pi-durable at each upgrade. |
| A new server does not work with an old bundle | Keep the shared tables small and compatible. Stop the run with a clear reason. |

## Spike

The spike has three parts, in this order:

1. `PostgresStorage` passes the storage test suite of pi-durable. Done, see [the result](../spikes/postgres-storage/README.md).
2. A bundle with Effect and pi-durable runs as a separate process. Done, see [the result](../spikes/bundle/README.md).
3. A workflow with steps and one fake agent survives a stop before and after each save. Done, see [the result](../spikes/workflow-engine/README.md).

The third part succeeds if:

- no step with a saved result runs again
- the agent gets each prompt once
- the worker exits while the run waits for an approval, and a new worker continues the run
- a run continues on its bundle after the workflow source changes
- a second worker for the same run cannot write
- the engine uses only the public API of pi-durable

## Open questions

1. How long does Segno keep the data of ended runs and unused bundles?
