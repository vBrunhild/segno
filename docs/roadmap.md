# Segno roadmap


This document lists the planned features, their order and what they require from the code that exists today. [The design](design.md) describes how Segno works. The beans in `docs/beans` hold the detailed tasks.

Build a feature only in its stage. Prepare for a later stage only if the change would be expensive then.

## Decisions behind this order

- **Workflows live outside Segno**, in repositories that have Segno as a dependency. Segno contains only the engine and small examples.
- **The user can always see what a run does.** The live board and the history are part of stage 1, and are ready before the first real workflow runs.
- **The router is a workflow.** It gets saved steps, versions, tests and costs like any other workflow. The `kind` field and the rules are removed, because a caller that knows the kind can name the workflow.
- **The builtin orchestrator agent and MCP clients use the same tools.** One toolkit defines them, so a new tool reaches both at once.
- **Decide with a cheap model first.** A decision model answers a typed question with a confidence. If the confidence is too low, a language model or an agent decides. The email workflow and the router share this function.
- **An agent can run a draft of a workflow, but only the user can make it live.**
- **Each external service has an interface, a real implementation and a fake.** Unit tests and drafts use the fake. See "Services" in [the coding guidelines](coding.md).
- **Segno can run on a server.** The CLI and MCP clients can connect from other machines.
- **An agent with file tools or `bash` always runs them in a sandbox.** There is no setting to turn it off. See [Sandbox](#sandbox).

## Stage 1: run agents on a repository

Result: a workflow gives work on a repository to agents, and the user can follow each run live.

A typical workflow prepares a checkout, asks a worker agent, runs the checks and asks a reviewer agent. The reviewer accepts the work or sends it back. A second workflow can start one such run for each task in a list.

| Feature | Notes |
| --- | --- |
| Sandbox spike | First, because the result can change the design. See [Sandbox](#sandbox). |
| Remove `kind` and the rules | A submission names its workflow. |
| Run events | The start and end of each step, agent turns, tool calls, cost, logs and errors, in one table. The API sends new events to clients as they arrive. |
| Telemetry | Time, tokens, CPU, memory and disk of each step. See [Telemetry](#telemetry). |
| Live board and history | Shows runs in progress, the current step or tool and its duration, turns, cost, past runs and their conversations. |
| CLI | `serve`, `submit`, `status`, `cancel`. |
| Worker limit | Counts only runs that need a process now. |
| Start a run from a workflow | A workflow starts runs and waits until one of them ends. Cancel stops the child runs first. |
| Agent definitions and agent loop | Typed answers, a conversation that continues after a rework, and retries after a failure of the model API. |
| File tools and `bash` | `read` or `full` access for each request, only in the sandbox. |
| Compaction | An agent can take many turns for one answer. |
| Price list | The cost of each reply is an event. |


## Stage 2: classify email

Result: Segno watches a Gmail inbox and sends a push message for each important email.

| Feature | Notes |
| --- | --- |
| Secrets for each workflow | Only the email workflow gets the Gmail token. |
| Gmail source | Polls for new messages and submits one task for each. Saves its position in Postgres. Push needs Google Cloud Pub/Sub, so it can come later. |
| `decide` | Asks Jev first, then a language model. Saves the answer, the confidence and the model that decided. |
| `notify` | Sends a message through the ntfy server of the user, with an access token. |
| Deployment | A container for the VPS, with a proxy for TLS. Test that workers start in it. |
| `ClassifyEmail` | The message ID is the idempotency key, so an email is classified once. |

Set the confidence limit with a set of real emails that the user labelled. Measure missed important emails separately from false alarms.

The full email text can go to TypeSafe and to the provider of the language model. The user agreed to this.

The email text is untrusted. The models only return a label, and code decides what happens next.

## Stage 3: control runs

Result: agents can see and control what Segno does, and Segno is safe to leave running.

| Feature | Notes |
| --- | --- |
| MCP server, first part | List workflows and runs, read state, logs and telemetry, start and cancel runs. The tools are one toolkit, which the orchestrator agent uses in stage 4. |
| Tokens with roles | An agent token cannot approve, and can start only the workflows that the user allows for agents. See [Approvals](#approvals). |
| Schedules | Create, list and delete them through the API, the CLI and MCP. |
| Saved bundles | Each run continues on the code that it started with. |
| Cost limit | Includes the cost of decision models. |
| Finalizers after five crashes | They do not run today. |
| Cleanup of old runs and bundles | Emails create many small runs. |

Until saved bundles exist, finish or cancel all runs of a workflow before its code changes.

## Stage 4: router and orchestrator agent

Result: the user or an agent sends free text, and Segno finds the right work. The user can also talk to an agent that controls Segno.

| Feature | Notes |
| --- | --- |
| Workflow catalog | Name, description and input schema of each workflow, readable through the API. |
| `Route` | `decide` picks a workflow from the catalog. If it is not sure, an agent decides. |
| Ask the user | `approve` in the CLI, a list of waiting questions, and answers that contain text. |
| Message to an existing run | The router can add information to work that is in progress. |
| Orchestrator agent | Lists, inspects, starts, schedules and cancels work with the tools of the MCP server. See [Orchestrator agent](#orchestrator-agent). |
| AG-UI endpoint | The user talks to the orchestrator agent through it. The answer arrives as server-sent events. |

The router can start a workflow, add to a run, ask the user or ignore the message. Code validates the input before the run starts.

## Stage 5: agents write workflows

Result: an agent creates or edits a workflow through MCP, tests it, and the user makes it live.

| Feature | Notes |
| --- | --- |
| Drafts | A draft has its own bundle and never replaces the live version. |
| Sandbox for a whole worker | Required before the first draft runs. See [Sandbox](#sandbox). |
| Test runs | Use the fake of each service, no secrets and a separate database. |
| MCP server, second part | Create, edit, check and test a draft. The orchestrator agent gets these tools too. |
| Approval of a draft | The user sees the diff and the test results. |

A worker today can read the files of the user and has the address of the Segno database. Without a sandbox, a draft could read secrets and approve itself.

## Later, without an order

- Locks between runs
- Scratch directories, existing directories and containers
- Approval buttons in ntfy

## Not planned

- GitHub and calendar integration
- More than one user
- Workers on more than one machine

## Prepare now

These changes are cheap before the CLI and expensive after it.

| Change | Needed by |
| --- | --- |
| A submission names a workflow, without `kind` | Stage 1 |
| Each task records its source: CLI, Gmail, schedule, MCP or another run | Stages 1 to 4 |
| A suspended run shows its reason: approval, child runs, timer or cost limit | Stages 1, 3 and 4 |

## Sandbox

The sandbox has two uses:

- **Agent tools:** the file tools and `bash` run in the sandbox. The agent loop stays in the worker, so the model keys and the database address stay outside.
- **Drafts:** the whole worker runs in the sandbox, because the code of the workflow is not trusted yet.

Rules for both:

- Only the directory of the request is visible, and the programs that the tools need. With `read` access, the directory is read-only.
- The sandbox gets no secrets, no home directory and no access to the Segno API or its database. A draft gets a temporary Postgres server of its own.
- The network is off by default. A workflow can allow hosts, IP addresses and ports for each agent. See [Network](#network).
- Memory, processes and time have limits.
- If the sandbox cannot start, the request fails. The tools never run without it.

Each sandbox is a Firecracker micro VM, because a sandbox without a VM shares the kernel of the host. A workflow gets the VM as a resource, and an agent with file tools or `bash` cannot start without one.

The root service `segno-vmd` starts each VM under `jailer` of Firecracker, with its own user ID and without a network interface. `jailer` needs root, so this small service is the only part that runs as root. Segno runs as a normal user.

The spike in `spikes/micro-vm/` showed:

- A VM with two databases and a web server boots in about 8 seconds. The copy of its write disks comes on top.
- The VM has no shared folder. Git moves commits in and out through vsock.
- `jj commit` in the VM takes about 0.3 seconds with 10 new files, and 0.6 seconds with 2,000. A test killed the VM during commits. With the default ext4 options, 6 of 8 kills damaged the repository. With `nodelalloc`, 0 of 7 did. A new `jj` repository from the last saved commit worked after all 7 damaged cases, and no saved step was lost.
- jj-vfs and jj-server are not used. jj-vfs lost files after `sync` when its process was killed. jj-server needed 26 to 53 seconds for 2,000 new files, and one token gives access to all repositories.

Later, snapshots can make the start faster. A copy of a running VM with the same environment was ready in 2.5 to 5.6 seconds. Three points need a solution first:

- Firecracker does not defend against a crafted snapshot, so `segno-vmd` must create each snapshot itself from an imported image.
- The clock of a copy is old after the restore, so Segno must set it.
- Programs that create secrets must start after the restore, because copies start with the same memory.

A VM needs `/dev/kvm`. The VPS does not have it, so agents with file tools or `bash` cannot run there. The email workflow does not need them.

Two rules follow for work on a repository:

- **Each slot gets its own clone.** The workspaces of one jj repository share a store, so a sandbox with write access to that store could change all of them. A step outside the sandbox fetches the result from the clone.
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

## Orchestrator agent

The orchestrator agent is builtin. It answers questions about Segno and controls it for the user.

- **Tools:** the toolkit of the MCP server. `McpServer.toolkit` of Effect serves the same `Toolkit` that an agent uses. The agent gets each tool in the stage that adds it. Editing workflows comes in stage 5, as drafts.
- **Endpoint:** `AgUiServer.endpoint` of Effect adds an [AG-UI](https://effect.website/docs/v4/api/effect/ai/AgUi) endpoint to our HTTP API. The client sends a `POST` request and reads server-sent events. The endpoint requires the token, like all others.
- **Rights:** the agent has the role of an agent. It cannot approve a run or make a draft live, even if the user asks for it in the chat. The user does that outside the conversation.
- **Allowed workflows:** the agent can start and schedule only the workflows that the user allows for agents. A new workflow is not allowed until the user allows it. The same list applies to MCP clients.
- **Conversation:** Segno saves its own copy and trusts only that copy. AG-UI clients send the whole conversation with each request, but Segno takes only the new message of the user from it. So a client cannot invent earlier tool results.
- **Instructions from the client are ignored.** `AgUi.toPrompt` drops them by default.
- **Untrusted text:** logs and results can contain text from emails or web pages that tries to give instructions. The tools check the rights, not the agent.

The router chooses the work for one message without a conversation. The orchestrator agent can call it, or start a workflow directly.

## Approvals

An agent must not approve its own work. A separate token stops an agent that uses MCP. It does not stop an agent that can read the token of the user from a file, for example the settings of the CLI on a laptop.

## Open questions

1. Where does the source of a workflow live? Proposal: in a Git or jj repository, so a draft is a change with a normal diff.
