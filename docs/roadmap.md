# Segno roadmap


This document lists the planned features, their order and what they require from the code that exists today. [The design](design.md) describes how Segno works. The beans in `docs/beans` hold the detailed tasks.

Build a feature only in its stage. Prepare for a later stage only if the change would be expensive then.

## Decisions behind this order

- **Workflows live outside Segno**, in repositories that have Segno as a dependency. Segno contains only the engine and small examples.
- **The user can always see what a run does.** The live board and the history are part of stage 1, and are ready before the first real workflow runs.
- **Segno is a workflow engine and does not choose the work.** Each task names its workflow. A router or an orchestrator agent can be a separate project that uses Segno as a dependency or through its API.
- **Decide with a cheap model first.** A decision model answers a typed question with a confidence. If the confidence is too low, a language model or an agent decides. Each workflow can use this function.
- **An agent can run a draft of a workflow, but only the user can make it live.**
- **Each external service has an interface, a real implementation and a fake.** Unit tests and drafts use the fake. See "Services" in [the coding guidelines](coding.md).
- **Segno can run on a server.** The CLI and MCP clients can connect from other machines.
- **An agent with `bash` always runs it in a sandbox.** There is no setting to turn it off. See [Sandbox](#sandbox).

## Stage 1: run agents on a repository

Result: a workflow gives work on a repository to agents, and the user can follow each run live.

A typical workflow prepares a checkout, asks a worker agent, runs the checks and asks a reviewer agent. The reviewer accepts the work or sends it back. A second workflow can start one such run for each task in a list.

| Feature | Notes |
| --- | --- |
| Sandbox spike | First, because the result can change the design. See [Sandbox](#sandbox). |
| Remove `kind` and the rules | A submission names its workflow. |
| Workflow repositories and saved bundles | Workflows live in their own repositories. A deploy makes a version live, and each run continues on the code that it started with. |
| Run events | The start and end of each step, agent turns, tool calls, cost, logs and errors, in one table. A client asks the API for the events after a number. |
| Telemetry | Time, tokens, CPU, memory and disk of each step. See [Telemetry](#telemetry). |
| Live board and history | Shows runs in progress, the current step or tool and its duration, turns, cost, past runs and their conversations. |
| CLI | `serve`, `submit`, `status`, and `run` to pause, resume, drain, cancel or stop. |
| Worker limit | Counts only runs that need a process now. |
| Start a run from a workflow | A workflow starts runs and waits until one of them ends. Cancel stops the child runs first. |
| Agent definitions and agent loop | Typed answers, a conversation that continues after a rework, and retries after a failure of the model API. |
| Radius as the model provider | The workflow chooses the model, the thinking level and the prompt cache of each conversation. |
| `bash` for agents | Only in the sandbox. The first version has no file tools. An experiment decides if they are worth adding (`segno-237uz`). |
| Compaction | The agent folds finished turns into summaries. See [the design](design.md#compaction). |
| Cost of each reply | An event. Radius reports the cost. The price list is for providers that report only tokens, so it can wait for the first of them. |

## Stage 2: sources and notifications

Result: Segno starts runs for events from other services, and a workflow can send a push message.

| Feature | Notes |
| --- | --- |
| Secrets for each workflow | A workflow gets only the secrets that it names. |
| Gmail source | Polls for new messages and submits one task for each. Saves its position in Postgres. Push needs Google Cloud Pub/Sub, so it can come later. |
| `decide` | Asks Jev first, then a language model. Saves the answer, the confidence and the model that decided. |
| `notify` | Sends a message through the ntfy server of the user, with an access token. |
| Deployment | A container, with a proxy for TLS. Test that workers start in it. |

The text of an email is untrusted. The models only return a label, and code decides what happens next.

## Stage 3: control runs

Result: agents can see and control what Segno does, and Segno is safe to leave running.

| Feature | Notes |
| --- | --- |
| MCP server, first part | List workflows and runs, read state, logs and telemetry, start and cancel runs. The list has the name, description and input schema of each workflow. |
| Tokens with roles | An agent token cannot approve, and can start only the workflows that the user allows for agents. See [Approvals](#approvals). |
| Ask the user | `approve` in the CLI, a list of waiting questions, and answers that contain text. |
| Schedules | Create, list and delete them through the API, the CLI and MCP. |
| Cost limit | Includes the cost of decision models. |
| Finalizers after five crashes | They do not run today. |
| Cleanup of old runs and bundles | Emails create many small runs. |

## Stage 4: agents write workflows

Result: an agent creates or edits a workflow through MCP, tests it, and the user makes it live.

| Feature | Notes |
| --- | --- |
| Drafts | A draft has its own bundle and never replaces the live version. |
| Sandbox for a whole worker | Required before the first draft runs. See [Sandbox](#sandbox). |
| Test runs | Use the fake of each service, no secrets and a separate database. |
| MCP server, second part | Create, edit, check and test a draft. |
| Approval of a draft | The user sees the diff and the test results. |

A worker today can read the files of the user and has the address of the Segno database. Without a sandbox, a draft could read secrets and approve itself.

## Later, without an order

- More model providers: OpenAI, Anthropic, OpenRouter, and custom providers with a compatible API
- Messages to a run that is in progress. Each message must be a saved step, so that a replay reads the same messages in the same order.
- Locks between runs
- Scratch directories, existing directories and containers
- Approval buttons in ntfy

## Not planned

- A router or an orchestrator agent in Segno
- GitHub and calendar integration
- More than one user
- Workers on more than one machine

## Prepare now

These changes are cheap before the CLI and expensive after it.

| Change | Needed by |
| --- | --- |
| A submission names a workflow, without `kind` | Stage 1 |
| Each task records its source: CLI, Gmail, schedule, MCP or another run | Stages 1 to 3 |
| A suspended run shows its reason: approval, child runs, timer or cost limit | Stages 1 and 3 |

## Sandbox

The sandbox has two uses:

- **Agent tools:** `bash` runs in the sandbox. The agent loop stays in the worker, so the model keys and the database address stay outside.
- **Drafts:** the whole worker runs in the sandbox, because the code of the workflow is not trusted yet.

Rules for both:

- Only the directory of the request is visible, and the programs that the tools need. A reviewer gets its own copy of the commit in its own sandbox, so it cannot change the work of another agent.
- The sandbox gets no secrets, no home directory and no access to the Segno API or its database. A draft gets a temporary Postgres server of its own.
- The network is off by default. A workflow can allow hosts, IP addresses and ports for each agent. See [Network](#network).
- Memory, processes and time have limits.
- If the sandbox cannot start, the request fails. The tools never run without it.

Each sandbox is a Firecracker micro VM, because a sandbox without a VM shares the kernel of the host. A workflow gets the VM as a resource, and an agent with `bash` cannot start without one.

The root service `segno-vmd` starts each VM under `jailer` of Firecracker, with its own user ID and without a network interface. `jailer` needs root, so this small service is the only part that runs as root. Segno runs as a normal user.

A spike showed:

- A VM with two databases and a web server boots in about 8 seconds. The copy of its write disks comes on top.
- The VM has no shared folder. Git moves commits in and out through vsock.
- `jj commit` in the VM takes about 0.3 seconds with 10 new files, and 0.6 seconds with 2,000. A test killed the VM during commits. With the default ext4 options, 6 of 8 kills damaged the repository. With `nodelalloc`, 0 of 7 did. A new `jj` repository from the last saved commit worked after all 7 damaged cases, and no saved step was lost.
- jj-vfs and jj-server are not used. jj-vfs lost files after `sync` when its process was killed. jj-server needed 26 to 53 seconds for 2,000 new files, and one token gives access to all repositories.

Later, snapshots can make the start faster. A copy of the same VM, already running, was ready in 2.5 to 5.6 seconds. Three points need a solution first:

- Firecracker does not defend against a crafted snapshot, so `segno-vmd` must create each snapshot itself from an imported image.
- The clock of a copy is old after the restore, so Segno must set it.
- Programs that create secrets must start after the restore, because copies start with the same memory.

A VM needs `/dev/kvm`. Many virtual servers do not have it, so agents with `bash` cannot run there. Other workflows can.

Two rules follow for work on a repository:

- **Each run gets its own clone.** The workspaces of one jj repository share a store, so a sandbox with write access to that store could change all of them. A step outside the sandbox fetches the result from the clone.
- **Files from an agent are not trusted outside the sandbox.** Hooks and configuration in the clone could run commands. Steps outside the sandbox must not run them.

Not tested yet: a complete agent request in the VM, and whether the limits for memory, processes and time hold.

### Network

The sandbox has no network of its own. Its only way out is a socket to a proxy that runs outside the sandbox. A probe with `curl` reached an allowed host. The proxy refused another host and an IP address, and connections that did not use the proxy failed.

- A rule names a host or an IP range, and a port. Everything else is refused.
- The proxy looks up the address of a host. It refuses private and local addresses, unless a rule names the IP range.
- Each allowed and refused connection becomes a run event.
- A rule cannot name a path of an HTTPS URL, because the proxy sees only the host. If a workflow needs that, give the agent a tool that makes the request.
- A program that does not support a proxy cannot connect. It needs a tool or its own forwarded port.
- An agent can send data to each host that a rule allows.

## Telemetry

Segno records what each step used. The recording starts in stage 1, because nobody can measure a past run again. The board, the API and the MCP tools show the numbers for each step and for the whole run.

| Measure | Source |
| --- | --- |
| Time | Start and end of each step. The time that a run waits, for example for an approval, is separate. |
| Tokens and cost | Each model reply: input, output, cache reads, cache writes, and the model. |
| CPU, peak memory and disk of a command | The guest program measures each command in the VM. |
| CPU, memory and disk of a VM | The control group of the VM on the host. This includes the databases and the web server in the VM. |
| CPU and memory of a worker | The control group of the worker. |

Steps that run at the same time in one worker share its process. Segno cannot divide the CPU and memory of the worker between them, so it shows these numbers for the run and not for each step.

A repeated step keeps the numbers of each attempt. Otherwise a crash would hide its cost.

## Approvals

The tools of the MCP server check the rights, not the agent. Logs and results can contain text from emails or web pages that tries to give instructions.

An agent must not approve its own work. A separate token stops an agent that uses MCP. It does not stop an agent that can read the token of the user from a file, for example the settings of the CLI on a laptop.

## Open questions

1. Where does the source of a workflow live? Proposal: in a Git or jj repository, so a draft is a change with a normal diff.
