# Segno roadmap


This document lists the planned features, their order and what they require from the code that exists today. [The design](design.md) describes how Segno works. The beans in `docs/beans` hold the detailed tasks.

Build a feature only in its stage. Prepare for a later stage only if the change would be expensive then.

## Decisions behind this order

- **The first real workflow classifies email.** It needs no checkout, no file tools and no agent loop, so it is smaller than a workflow that changes code.
- **The router is a workflow.** It gets saved steps, versions, tests and costs like any other workflow. The `kind` field and the rules are removed, because a caller that knows the kind can name the workflow.
- **Decide with a cheap model first.** A decision model answers a typed question with a confidence. If the confidence is too low, a language model or an agent decides. The email workflow and the router share this function.
- **An agent can run a draft of a workflow, but only the user can make it live.**
- **Each external service has an interface, a real implementation and a fake.** Unit tests and drafts use the fake. See "Services" in [the coding guidelines](coding.md).
- **Segno runs on a VPS of the user, next to ntfy.** The CLI and MCP clients connect from other machines.
- **An agent with file tools or `bash` always runs them in a sandbox.** There is no setting to turn it off. See [Sandbox](#sandbox).

## Stage 1: classify email

Result: Segno watches a Gmail inbox and sends a push message for each important email.

| Feature | Notes |
| --- | --- |
| Remove `kind` and the rules | A submission names its workflow. Do this before the CLI uses the API. |
| CLI | `serve`, `submit`, `status`, `cancel`. |
| Worker limit | After a night offline, 200 emails must not start 200 processes. |
| Secrets for each workflow | Only the email workflow gets the Gmail token. |
| Gmail source | Polls for new messages and submits one task for each. Saves its position in Postgres. Push needs Google Cloud Pub/Sub, so it can come later. |
| `decide` | Asks Jev first, then a language model. Saves the answer, the confidence and the model that decided. |
| `notify` | Sends a message through the ntfy server of the user, with an access token. |
| Deployment | A container for the VPS, with a proxy for TLS. Test that workers start in it. |
| `ClassifyEmail` | The message ID is the idempotency key, so an email is classified once. |

Set the confidence limit with a set of real emails that the user labelled. Measure missed important emails separately from false alarms.

The full email text can go to TypeSafe and to the provider of the language model. The user agreed to this.

The email text is untrusted. The models only return a label, and code decides what happens next.

## Stage 2: see and control runs

Result: the user and their agents can see what Segno does, and Segno is safe to leave running.

| Feature | Notes |
| --- | --- |
| Run events | The start and end of each step, decisions, logs and errors, in one table. The CLI and MCP read it. |
| MCP server, first part | List workflows and runs, read state and logs, start and cancel runs. |
| Tokens with roles | An agent token cannot approve. See [Approvals](#approvals). |
| Schedules | Create, list and delete them through the API, the CLI and MCP. |
| Saved bundles | Each run continues on the code that it started with. |
| Price list and cost limit | Includes the cost of decision models. |
| Finalizers after five crashes | They do not run today. |
| Cleanup of old runs and bundles | Emails create many small runs. |

## Stage 3: router

Result: the user or an agent sends free text, and Segno finds the right work.

| Feature | Notes |
| --- | --- |
| Agent definitions and agent loop | The first agent is the fallback of the router. |
| Workflow catalog | Name, description and input schema of each workflow, readable through the API. |
| Start a run from a workflow | The new run records which run started it. |
| `Route` | `decide` picks a workflow from the catalog. If it is not sure, an agent decides. |
| Ask the user | `approve` in the CLI, a list of waiting questions, and answers that contain text. |
| Message to an existing run | The router can add information to work that is in progress. |

The router can start a workflow, add to a run, ask the user or ignore the message. Code validates the input before the run starts.

## Stage 4: agents write workflows

Result: an agent creates or edits a workflow through MCP, tests it, and the user makes it live.

| Feature | Notes |
| --- | --- |
| Drafts | A draft has its own bundle and never replaces the live version. |
| Sandbox | Required before the first draft runs. See [Sandbox](#sandbox). |
| Test runs | Use the fake of each service, no secrets and a separate database. |
| MCP server, second part | Create, edit, check and test a draft. |
| Approval of a draft | The user sees the diff and the test results. |

A worker today can read the files of the user and has the address of the Segno database. Without a sandbox, a draft could read secrets and approve itself.

## Stage 5: work on code

Result: Segno makes a small change in its own repository.

| Feature | Notes |
| --- | --- |
| Resources with cleanup | The first resource is `Checkout`. |
| File tools and `bash` | `read` or `full` access for each request. They run only in the sandbox from stage 4. |
| Compaction | Coding conversations are longer than those of the router. |
| `SmallFix` | Create a checkout, ask an agent, run checks, wait for approval, commit. |

## Later, without an order

- Locks between runs
- Scratch directories, existing directories and containers
- Live output, a web panel, and approval buttons in ntfy

## Not planned

- GitHub and calendar integration
- More than one user
- Workers on more than one machine

## Prepare now

These changes are cheap before the CLI and expensive after it.

| Change | Needed by |
| --- | --- |
| A submission names a workflow, without `kind` | Stage 1 |
| Each task records its source: CLI, Gmail, schedule, MCP or another run | Stages 1 to 3 |
| A suspended run shows its reason: approval, timer or cost limit | Stages 2 and 3 |

## Sandbox

The sandbox has two uses:

- **Agent tools:** the file tools and `bash` run in the sandbox. The agent loop stays in the worker, so the model keys and the database address stay outside.
- **Drafts:** the whole worker runs in the sandbox, because the code of the workflow is not trusted yet.

Rules for both:

- Only the directory of the request is visible, and the programs that the tools need. With `read` access, the directory is read-only.
- The sandbox gets no secrets, no home directory and no access to the Segno API or its database. A draft gets a temporary Postgres server of its own.
- The network is off by default. A workflow can allow named hosts, for example a package registry.
- Memory, processes and time have limits.
- If the sandbox cannot start, the request fails. The tools never run without it.

Test first if Bubblewrap can do this on the host and in a Docker container. The alternative is one container for each request.

## Approvals

An agent must not approve its own work. A separate token stops an agent that uses MCP. It does not stop an agent that can read the token of the user from a file, for example the settings of the CLI on a laptop.

## Open questions

1. Where does the source of a workflow live? Proposal: in a Git or jj repository, so a draft is a change with a normal diff.
2. Can an MCP agent start every live workflow, or only those that the user allows?
