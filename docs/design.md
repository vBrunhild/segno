# Segno design

Status: draft. Four spikes tested the main risks, see [Spikes](#spikes). [The roadmap](roadmap.md) says when each part is built.

## Problem

Current AI workflow tools rely mostly on an orchestrator agent, that agent is responsible for spawning subagents, handing out their tasks and context, and then handling their output.
However much of that process can be deterministic scripts, saving tokens and making the process more reliable, removing the uncertainty aspect that LLM agents provide.

Segno makes the flow a TypeScript program. You (or an agent) write a workflow as a script, and Segno makes it durable.

## Goals

- Write a workflow as a script that hands work between agents and code.
- Declare the input, output, errors and dependencies of each workflow in its types.
- Continue every run after a crash or a restart.
- Let each workflow decide where a person must approve.
- Test a workflow with fake agents and fake services.

## Non-goals for the first version

- Support for more than one user.
- Support for operating systems other than Linux.
- Sources other than the CLI and Gmail, such as GitHub issues.
- Workers on more than one machine. Each worker would then need its own copy of the checkout, with Git commits to move the progress.
- A router or an orchestrator agent that chooses the workflow. This can be a separate project that uses Segno.
- An agent that writes workflows.

## Terms

| Term | Meaning |
| --- | --- |
| Source | Where tasks come from. The first sources are the CLI and Gmail. |
| Task | One request for work. It names a workflow and has a typed input. |
| Workflow | A named, versioned TypeScript program with typed input, output and errors. |
| Run | One execution of a workflow for one task. |
| Step | One unit of work in a run. Segno saves its result. |
| Agent | A model with instructions and tools that answers one request from a workflow. |
| Approval | A point where a run waits for the decision of a person. |
| Checkout | A directory with a Git or jj working copy of a repository, on its own branch. |
| Scratch directory | An empty directory without version control. |
| Resource | Something that a run holds and that must be cleaned up, such as a checkout. |
| Bundle | One JavaScript file with a workflow and everything that it imports. |
| Live version | The bundle of a workflow that a new run uses. |
| Server | The long-lived process that accepts tasks and starts workers. |
| Process worker | A separate process that works on one run. It is not a thread. This document also calls it a worker. In code, the name is always `ProcessWorker`. |

## Main flow

1. A source sends a task to the server, for example the CLI or the Gmail source.
2. The task names its workflow. If the workflow has no live version, Segno rejects the task and shows the reason.
3. Segno starts the live bundle, which validates the task input against the input schema of the workflow.
4. Segno saves a new run with the workflow name, the workflow version and the input.
5. When a place is free, the server starts a worker with the bundle of the run.
6. The worker runs the steps and the agents. It saves the result of each step.
7. When the run waits for a person, a lock or a timer, it is suspended and the worker exits. The server starts a new worker when the run can continue.
8. The run ends with a typed result or a typed error. Segno shows it to the user.

## Tasks

A task names its workflow:

```ts
{
  workflow: "FixIssue",
  input: { repo: "segno", issue: 12 },
  source: "cli"
}
```

The input schema of the workflow validates `input`. `source` names the program that sends the task. Segno saves it with the task and does not check it.

Segno does not choose the workflow. The source names it.

### Decisions

`decide` answers a typed question in two stages:

1. A cheap decision model answers with a confidence. The first one is Jev.
2. If the confidence is below the limit of the question, a language model or an agent decides.

The answer is a saved step. It contains the confidence and the model that decided.

## Workflows

Workflows use Effect and its `effect/workflow` module. The type `Effect<Success, Error, Requirements>` declares the output, the expected errors and the dependencies.

This example shows the intended style. `Resource` does not exist yet. The other names of Segno are in `src/index.ts`.

```ts
export default defineWorkflow({
  name: "FixIssue",
  description: "Fixes an issue of a repository and opens a pull request",
  input: Schema.Struct({ repo: Schema.String, issue: Schema.Finite }),
  output: PullRequest,
  errors: Schema.Union([ChecksFailed, ReviewRejected]),
  sameWork: ({ repo, issue }) => `${repo}#${issue}`,
  costLimit: 10,

  run: Effect.fn(function* (input) {
    const checkout = yield* Resource.acquire(Checkout, { repo: input.repo });
    const fixer = yield* Fixer.start({ model: "radius/large-model" })
      .pipe(Effect.provideService(Agent.Checkout, checkout));
    const fix = yield* fixer.ask({ name: "fix", prompt: fixBrief(input) });
    yield* runChecks(checkout);

    const copy = yield* Resource.acquire(Checkout, { repo: input.repo, commit: fix.commit });
    const reviewer = yield* Reviewer.start({ model: "radius/small-model" })
      .pipe(Effect.provideService(Agent.Checkout, copy));
    yield* reviewer.ask({ name: "review", prompt: reviewBrief(fix) });
    yield* waitForApproval("open-pull-request");
    return yield* openPullRequest(checkout);
  }),
});
```

A workflow does not need a directory. For example, a workflow can read a calendar and send a summary by email.

Each workflow has a name, a version, a description and an input schema. People and agents choose a workflow by its description.

### Rules for workflow authors

- Only define things at the top level of a file. This code runs at each build, deploy and submission, and at each start of a worker.
- Do all I/O in a `step`. This includes reads of the clock and random values. Do not use `Activity.make` of Effect: an approval can run it twice, and it records no events.
- Never put text from an agent in the name of an approval. The person who approves sees this name in the confirmation. Segno accepts at most 60 letters, digits, spaces, dots, dashes and underscores.
- Give each step, approval and request to an agent a name that is unique in the run and is the same on each replay. In a loop, add the number of the round. A second use of a name fails the run, because it would get the saved result of the first use.
- Make each step safe to run twice. For an email or a payment, use an API that accepts an idempotency key.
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

A trial runs code that is not deployed. It always starts a new run, also for the same input. Submissions never find a trial, so it cannot replace a live run. The live board marks it with "trial, not live".

### Workflow versions

Workflows live in their own repositories, outside Segno:

```text
~/.local/share/segno/repositories/     $XDG_DATA_HOME/segno/repositories, if the variable is set
  my-workflows/                        a clone, or a symlink to one
    workflows/
      MigratePage/
        main.ts                        the default export is the result of defineWorkflow
        prompt.md
    shared/                            optional code for several workflows
    package.json                       optional packages
```

The full name of a workflow is `my-workflows/MigratePage`. The first part is the name of the clone or symlink. The second part is the name of the directory, and `defineWorkflow` must have the same name. Segno always saves and shows the full name. A command also accepts `MigratePage` while only one repository has it.

Segno builds each workflow into one file, the bundle, with `Bun.build` and removes comments and whitespace. Imports of `segno` and Effect go to the packages of Segno, so a program never has two copies of Effect. The version is the SHA-256 hash of the bundle. A change of format, comments or types does not change the version. A change of logic does, also in imported code. The same source usually gives the same hash, but Bun does not guarantee it. Another hash only means one more saved bundle.

`segno check` builds a workflow and then checks its types with `bun check`. It starts no run. It always uses the types of the installed Segno and ignores a `tsconfig.json` of the repository, so a repository needs no copy of `segno` or Effect.

For the types, Segno writes `~/.local/share/segno/tsconfig.json` again at each check. An editor finds this file if you open the repository through `repositories/`. If the repository has its own `tsconfig.json`, or you open it at another path, add `"extends": "<home>/.local/share/segno/tsconfig.json"` to the file of the repository.

A new version goes live only with a deploy. The client builds the bundle and sends it to the server, because the server can run on another machine. The server starts the bundle once to read its name, saves it and makes it live. If the directory of a workflow is removed or renamed, the live version stays.

The bundle contains the workflow, the service implementations, the agent prompts and tools, Effect and all other packages. Segno saves it in the database under its hash. A new run uses the current version. An unfinished run continues on its saved version.

The bundle also contains the version of Bun that built it. If a worker runs the bundle with another version of Bun, the run shows a warning with both versions. The run still continues.

Before each start of a worker, the server compares the hash of the saved code with the version of the run. If the code is missing or damaged, the run fails and shows this reason.

These parts are not in the bundle:

- Secrets. The server gives them to the worker.
- Bun itself. A bundle runs with the installed version.
- External programs and systems, such as Git, container images and remote APIs. They can change during a run.

A fix in a service does not reach unfinished runs. The same is true for another choice of model. To use the change, cancel the run and submit the task again.

### Cost limit

The default cost limit is $5 for each run. The setting `SEGNO_COST_LIMIT` changes the default, and a workflow can set its own limit.

Segno checks the limit before each request to a model. When the run reaches the limit, it is suspended. The user then raises the limit or cancels the run. One request can go past the limit. If agents work at the same time, one request of each agent can go past it.

A new limit that is not higher than the cost changes nothing: the run stays suspended. While a run is suspended, its VM is stopped, as during an approval.

A conversation can instead fail with `CostLimitReached`: `start({ model, atCostLimit: "fail" })`. Use this in a run that nobody watches, for example a child run of a queue.

Radius reports the cost of each reply in dollars, and Segno saves that cost. Other providers can report only tokens. For them, Segno calculates the cost:

1. The server downloads the price list from `https://models.dev/api.json` each day and saves it in Postgres. If the download fails, Segno keeps the saved prices, writes a warning with their age to the log and tries again after 10 minutes. A model that is no longer in the list keeps its last price.
2. The worker calculates the cost of each model reply. It saves the cost in the same step as the reply. The calculation uses the higher prices that some models have for long requests. A write to the `long` prompt cache costs twice the input price, because the list has only the price of the `short` one.
3. If a worker dies during a request, the provider can bill a reply that Segno never received. Segno then shows the cost of the run as incomplete. The same is true for a request that ended with an error, unless the provider refused it before a model read it, for example because of a rate limit.

If the provider reports no cost and the model has no price, the run fails before it sends its first request to that model. A calculated cost does not include discounts or taxes.

### Concurrency

By default, 3 runs can be active at the same time. Each active run has one worker, whatever number of agents it uses. The setting `SEGNO_MAX_ACTIVE_RUNS` changes this number. Other runs wait, and the oldest run starts first.

A worker stays alive while an agent works, so that run counts toward the limit. A suspended run has no worker and does not count.

Runs can use the same repository, because each run has its own checkout. Their changes can still conflict at merge.

### Control of a run

The board and `segno run` have the same controls:

| Control | Current work | Then |
| --- | --- | --- |
| Pause | Ends first | The run has no worker, and its VM is stopped. Resume continues it |
| Drain | Ends first, also the child runs | The workflow starts no new work and succeeds |
| Cancel | The current step ends first | The finalizers run, and the run is cancelled |
| Stop | Is interrupted, and its result is lost | The finalizers run, and the run is cancelled |

- The work that a pause waits for is one step, one request to a model or one tool call. A tool call in progress is therefore never cut in two.
- Pause, resume, cancel and stop also apply to the child runs. A child run that starts under a paused parent is paused too.
- A pause survives a restart of the server. Approvals and answers of child runs still arrive, and the run uses them after the resume.
- A cancel or a stop also ends a paused run.
- Only a workflow that asks for it supports drain. It calls `isDrainRequested` with a new name in each round, and each answer is a saved step:

  ```ts
  if (yield* isDrainRequested(`round ${round}`)) return result;
  ```

- A run with a bundle from before these controls does not see a pause while it works. It is paused when it next waits. After a stop, its next worker can run the interrupted step again before it ends.

### Child runs

A workflow can start runs of other live workflows and wait for them:

```ts
const page = yield* startRun({
  name: "page 1",
  workflow: "my-workflows/MigratePage",
  input: { page: "senha.php" },
});
const { run, outcome } = yield* waitForAnyRun({ name: "first", runs: [page] });
```

- The worker only saves the request. The server starts the run, because it knows the live version. The same rules apply as for each other submission, see "Repeated tasks".
- `waitForAnyRun` returns the first run that ended, with its result and its cost. If the server refused the run, it returns the reason. The parent has no worker while it waits, so it does not count toward the limit.
- When the parent ends, Segno cancels the runs that it started and that still work. A run that already existed belongs to nobody and continues.
- A cancel of the parent first cancels its child runs. The parent gets the cancel after they ended, so its finalizers run last.
- Each run has its own cost limit. The costs of the child runs do not count toward the limit of the parent.
- A run must not wait for its own work or for the work of a run that started it. Both would wait without an end, until somebody cancels one.

### Widgets

A workflow can show its own data on the page of its run:

```ts
yield* showWidget(
  "last merged",
  Widget.table({
    columns: ["Page", "Merged", "Cost"],
    rows: [[Widget.run(page), Widget.time(endedAt), Widget.dollars(0.25)]],
  }),
);
```

- The kinds are `Widget.counts`, `Widget.progress` and `Widget.table`. A workflow sends data and never code for the page, so text of an agent in a widget stays text.
- A widget with the same name replaces the earlier one. The page shows the widgets in the order in which the workflow first showed them, and keeps the last content after the run ended.
- A replay does not bring back earlier content. A widget does not add a saved step. Do not call `showWidget` in a step.
- The values must come from the input or from saved steps, as for all code of a workflow. Take the time from a step.
- A table shows the first 100 rows and the number of the other rows. `Widget.run` links to a child run.
- Widgets have no buttons.

## Agents

An agent is a definition with typed output. Its tools are Effect tools, so the services that they need become requirements of the workflow.

```ts
const Fixer = Agent.make("fixer", {
  instructions: fixInstructions,
  tools: [ReadIssue],
  output: Fix,
  maxTurns: 80,
});

const fixer = yield* Fixer.start({
  model: "radius/large-model",
  thinking: "high",
  promptCache: "short",
});
const fix = yield* fixer.ask({ name: "fix", prompt: fixBrief(input) });
const rework = yield* fixer.ask({ name: "rework", prompt: reworkBrief(findings) });
```

- `start` begins an empty conversation. It sends nothing to the model.
- `ask` adds a prompt to the conversation and returns the typed output. The next `ask` continues the same conversation.
- A conversation answers one `ask` at a time. A second `ask` waits for the first one.

Segno runs the agent loop itself with `effect/ai`. The loop runs in the worker.

### Model providers

Segno can use [Radius](https://radius.earendil.com/), a gateway to the models of many labs, and the API of Anthropic. OpenAI, OpenRouter and custom providers come later. The loop does not know the provider, so a new provider changes only the layer that sends requests.

- Radius has its own protocol, `POST /v1/messages`, which streams the reply. Segno has a small client for it, and does not use the packages of Pi.
- Segno also has its own client for the Messages API of Anthropic. The package `@effect/ai-anthropic` does not stream the replies that Segno waits for, and it does not tell when a conversation is too long. The client supports the models with adaptive thinking, from version 4.6.
- Anthropic binds the thinking of a model to the messages before it, and a fold changes them. So Segno sends the thinking from before the last fold no longer to Anthropic. The rest of those turns stays.
- A reply counts only after its last event. If the stream ends early, the request failed.
- Name a fixed model in the workflow, not a virtual model of Radius. A virtual model can change to another model during a conversation.

### Model

The workflow names the model when it starts a conversation, so one agent can use different models for different tasks. The name is `<provider>/<model>`, for example `radius/claude-sonnet-5-6`. Only the first `/` separates the provider, because the name of a model can contain more. An unknown provider is a type error. Segno never changes to another provider by itself. `model` has no default. The model stays the same for the whole conversation.

### API keys

A provider can have several API keys with different names. The user chooses the key for each provider when a run starts, and the workflow cannot choose it.

- A run without a choice uses the key with the name `default`. If there is none, the first request to the provider fails. A key with another name is therefore never used by accident.
- Segno saves only the name of the key with the run. A replaced key also applies to unfinished runs.
- The server reads the keys again before each start of a worker, so a new key needs no restart.
- A worker gets only the keys of its run, one for each provider. No key enters a VM.
- A child run has the choice of its parent.
- The key is not part of the work. The same work with another key joins the existing run.

### Thinking level

The workflow chooses how much the model thinks when it starts a conversation. `thinking` is `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"` or `"max"`. The default is `"medium"`. A higher level costs more tokens. The level stays the same for the whole conversation.

### Prompt cache

Each turn sends the whole conversation again. With a prompt cache, the provider reads the known part at a lower price. The workflow chooses the cache when it starts a conversation:

| `promptCache` | Use |
| --- | --- |
| `"short"` | The default. The turns follow each other within a few minutes. |
| `"long"` | The agent often waits longer, for example for a slow test suite or for a reviewer. Writing to this cache can cost more. |
| `"none"` | A conversation with one request, which never reads the cache. |

The value is a wish. Each provider maps it to what the model supports, and how long an entry lives depends on the provider. Each saved reply has the tokens read from the cache and written to it, so the user can see if the choice was good.

### The loop

One turn is one request to the model and the tool calls of its reply:

1. Segno checks the cost limit and the turn limit.
2. It sends the conversation to the model and saves the reply as a step.
3. It runs the tool calls of the reply and saves each result as a step.
4. It adds the reply and the results to the conversation, and starts the next turn.

The loop ends only when the agent calls the tool `answer`. Segno adds this tool to each agent, and its input schema is the output schema of the agent. This works in the same way with each model provider. Segno also adds a sentence to each request of the workflow that tells the agent to call `answer`. It cannot force the call, because new Claude models refuse that.

| Reply of the model | What Segno does |
| --- | --- |
| A valid `answer` and no other call | `ask` returns the answer. |
| An `answer` that does not match the schema | The agent gets the schema error as the tool result. |
| An `answer` together with other calls | Segno runs the other calls and refuses the answer, because the agent has not seen their results. |
| Text without a tool call | Segno tells the agent to continue, or to call `answer`. |
| A reply that the token limit cuts off | Segno runs none of its calls, because the last one can be incomplete. It tells the agent to send a shorter reply. |

Each of these replies uses one turn, so the turn limit also ends a loop that makes no progress. The turn limit applies to each `ask`.

If all calls of a reply are marked `Tool.Readonly`, they run in parallel. Otherwise all calls run one after another. The results are always in the order of the calls.

### Compaction

A long conversation costs more with each turn, and at some point it does not fit into the model. The agent can therefore fold finished work into a summary. The agent chooses the turns and writes the summary. Code enforces the limits and never calls a model.

The idea and parts of the instructions come from [acp-kernel](https://github.com/ranxianglei/acp-kernel), the kernel of [billion-context](https://github.com/ranxianglei/billion-context), see [the third-party notices](../THIRD_PARTY_NOTICES.md). Segno has its own small version, because its saved steps already solve much of what the kernel does.

| Tool | Effect |
| --- | --- |
| `compress` | Folds one or more ranges of turns. Each range has a first turn, a last turn and a summary. |
| `restore` | Returns the original text of one folded turn as a tool result, without reasoning. The turn stays folded. |

Segno adds both tools to each agent. It numbers the turns of a conversation over all `ask` calls. The agent sees the number at the end of each tool result, such as `[Turn 4]`. Run events and step names have their own number, which starts again for each `ask`.

A fold works like this:

1. The conversation grew by about 50,000 tokens since the last suggestion or fold.
2. Segno adds a suggestion as its own message after the turn. It lists the ranges that the agent can fold with their sizes, and the rules for a good summary.
3. The agent calls `compress`, or continues its work. A suggestion is not an order.
4. From the next request on, a short note replaces the folded turns. The note names the turn that has the summary.

The rules for a summary come with the suggestion and not with the instructions, so a short conversation does not pay for them.

Code enforces these limits:

- A fold contains whole turns. A tool call and its result stay together.
- The requests of the workflow always stay in full. The last three turns also stay.
- A range has at least 5,000 tokens that are not folded yet, and its summary is shorter than them.
- A range contains all of an earlier fold or nothing of it. If it contains the fold, the new note replaces the earlier one.
- If one range is not valid, Segno folds nothing, and the agent gets the reason.

The size of a turn is an estimate: the output tokens that the provider reported, plus one token for each 4 characters of the results and of Segno's messages. The provider does not report the size of a single result.

A summary is part of a turn, so a later range can also contain it. The new summary must then include what is still important. If the range contains only the turn with the summary, the earlier note stays and names that turn, and a second note names the turn with the new summary.

The agent can call `compress` beside other tools. The fold also holds beside an `answer`, which Segno refuses as always. A cut-off reply folds nothing.

The summary stays in the `compress` call of the agent. It is not sent twice, and text from a file or a website never looks like a request of the workflow.

Compaction needs no saved state of its own. The `compress` call is part of a saved reply, and the sizes come from saved replies and results. A replay therefore builds the same folds without a request to a model. The original turns stay in the database.

Each fold changes the start of the conversation, so the provider must process the rest again without its cache. Small folds can therefore cost more than they save.

If a conversation still does not fit, `ask` fails with `ConversationTooLong`. A summary can also lose a detail that matters later. The experiment `segno-44cbf` compares this design with the full context and with fixed rules that need no summary.

### Failures of an agent

`ask` fails with one of these errors, and the workflow decides what to do:

| Error | Cause |
| --- | --- |
| `ModelFailed` | The request failed, and a retry did not help or cannot help. |
| `ReplyRefused` | The provider blocked the reply with a content filter. |
| `ReplyCutOff` | The token limit cut off two replies in sequence. |
| `TooManyTurns` | The agent reached its turn limit without a valid answer. |
| `ConversationTooLong` | The conversation does not fit into the model. See [Compaction](#compaction). |

Segno sends a request at most 5 times, with a longer wait before each retry. It retries only errors that can go away, such as a rate limit or a network error. A wrong key or an invalid request fails at once. If the provider asks for a wait of more than 5 minutes, the request also fails at once. A request without a complete reply after 10 minutes counts as a network error.

The conversation stays after an error. The workflow can continue it with another `ask`.

### What a step saves

| Step | Saved data |
| --- | --- |
| Prompt of an `ask` | The prompt of the workflow |
| Start of a tool call | The ID of the worker that started it |
| Check of the cost limit | If the next request is allowed |
| Model reply | The complete reply, the reason why it ended, the model, the tokens and the cost |
| Tool result | The result that the agent gets, and if it is an error |

Segno does not save the conversation itself. After a restart, the workflow runs again from the start, and the saved steps build the same conversation. The instructions and the tools cannot change, because they are in the bundle.

### After a crash

A new worker replays the saved steps and continues at the first step without a result:

| The worker stopped | What the new worker does |
| --- | --- |
| Between two steps | It starts the next step. |
| During a request to the model | It sends the request again. The cost of the run is incomplete, because the first request can also cost money. |
| During a tool that is safe to repeat | It runs the tool again. |
| During another tool, such as `bash` | It does not run the tool again. The agent gets the message that the tool was interrupted and may have run. |

An approval in another branch of the workflow does not stop a running step, of an agent or of the workflow. The workflow continues with the approval after that step ends. For the same reason, a cancel or an `Effect.timeout` around `ask` waits for the running step. With `bash`, that can take 30 minutes. Give a long step of a workflow its own time limit, inside `execute`.

One case does not work yet: if the workflow starts `ask` with `Effect.forkChild` and an approval arrives during `bash`, the run fails. Use `Effect.all`.

### `bash`

An agent gets `bash` if its definition lists the tool `Agent.Bash`. The first version has no file tools, so the agent reads and changes files with commands.

`Agent.Bash` needs the service `Agent.Checkout`, which is a VM and a directory in it. If the workflow does not provide it, the workflow does not compile:

```ts
const coder = Agent.make("coder", { tools: [Agent.Bash], ... });

const vm = yield* vms.start({ name: "coder", image: "web-app" });
const conversation = yield* coder
  .start({ model })
  .pipe(Effect.provideService(Agent.Checkout, { vm, directory: "/app" }));
```

Provide the checkout at each `start`, not around several agents. Otherwise two agents can share a VM by mistake.

The types protect against a mistake, not against hostile code. The code of a workflow and the handlers of its own tools run in the worker, outside the VM.


- The command always runs in the VM of the checkout, see [Virtual machines](#virtual-machines).
- Each command starts in the directory of the checkout. A `cd` or a variable does not stay for the next command.
- The time limit is 2 minutes. The agent can ask for at most 30 minutes, for example for a test suite. At the limit, the command and its child processes stop, and the agent gets the output so far.
- The agent gets the exit code and the last 30,000 characters of the output. If the start is missing, the result says how much. The agent can write a long output to a file and search in it.
- Segno runs `sync` in the VM before it saves the result.
- An exit code other than 0 is a normal result, not an error of the workflow. A signal that ends the command gives 128 plus its number, as in a shell. For example, SIGKILL gives 137.
- If the connection to the VM breaks, or the VM is silent for 30 seconds, or a command has no result 30 seconds after its time limit, Segno treats the VM as stopped, and the worker exits.
- If the command cannot start, for example because the directory is gone, the agent gets the reason.
- There is no tool for background commands. A command can start a program in the background. The program continues after the command, and it ends with the VM. If the command reaches its time limit, the program stops too. The first `bash` result after a restart of the VM says that background programs are gone.

### Access

Each agent with `bash` can change all files in its VM. There is no read-only mode, because a check of the command cannot enforce one, and tests also write files.

A reviewer therefore gets its own checkout of the commit, in its own VM. Its changes cannot reach the work of the other agent, and the workflow throws them away.

### Tools

- A tool error goes back to the model as a readable result. It does not fail the workflow. This includes a call to an unknown tool and input that does not match the schema.
- Each tool states if it is safe to repeat, with `Tool.Readonly` or `Tool.Idempotent`.
- Use `Schema.Finite` for numbers. `Schema.Number` also offers strings such as `"NaN"` to the model.

### Not in the first version of the loop

- Skills.
- Messages from a person while the agent works.
- A fallback model, and a change of the provider during a conversation. A saved reply can contain data that only its provider accepts.

## Resources

A resource still exists after a process stops, so Segno must save it and clean it up. The first version has two resources: the checkout and the virtual machine.

This example shows the intended style:

```ts
// Definition: what a workflow imports
class Checkout extends Resource.Service<Checkout>()("checkout", {
  input: Schema.Struct({ repo: Schema.String }),
  handle: Schema.Struct({ path: Schema.String, branch: Schema.String }),
  error: RepoNotFound,
}) {}

// Implementation: a layer that tests can replace
const CheckoutLive = Checkout.toLayer({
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
- A workflow uses the handle and does not save the path of a checkout itself. Segno can then change how a checkout moves between workers.
- `release` needs only the handle. It succeeds if the resource is already gone.
- Live objects, such as database connections and open files, are not resources. Use them inside one step with the `Scope` of Effect.

### Cleanup

1. Segno saves a record before `acquire` runs, so a crash cannot hide a resource.
2. When the block or the run ends, Segno sets the time of the release.
3. At that time, the server starts a worker with the bundle that created the resource. The worker calls `release`.
4. If `release` fails, Segno tries again. If it still fails, `segno resources` shows the resource as stuck.

A workflow can set the retention when it creates a resource. By default, Segno deletes a checkout after a run succeeds. It keeps the checkout for 7 days after a run fails or is cancelled. The settings file can change the duration.

### Virtual machines

An agent with `bash` works in a Firecracker micro VM. The loop of the agent runs in the worker, and only `bash` runs in the VM. The worker is a normal process, because it holds the model keys and the address of the database.

The root service `segno-vmd` starts the VM from an image that root imported. A workflow uses the name that root gave to the image at the import. `segno-vmd` answers with the image ID of this name, which is a hash of the content. A run saves the ID before it tries to start a VM for the first time, and each later try uses the saved ID, also if the first one failed. A later import can move the name to a new image. This affects only VMs without a saved ID.

The write disks of the VM are the resource. The VM itself lives only as long as the connection of the worker to `segno-vmd`:

- If the worker stops for any reason, the kernel closes the connection and `segno-vmd` stops the VM. The disks stay until the release.
- The server deletes the disks itself, because it needs only the run ID and the name of the VM. It does this after a run succeeds, and 7 days after a run fails or is cancelled. It tries a failed delete again each minute.
- The first start copies the write disks of the image. Each later start boots from these copies. There are no snapshots yet. See [Sandbox](roadmap.md#sandbox).
- Segno runs `sync` in the VM before it saves a step that used the VM.
- After each later start, Segno calls `onRestart` of the workflow before the next step uses the VM. This code can reset a database or start a program again. It must be safe to run twice.
- If only the VM stops, the worker exits too. The server starts a new worker, so there is only one way to recover. The agent learns that its command was interrupted.

If an agent fails, for example at its turn limit, the VM keeps running and the workflow decides what to do.

Not in the first version: a clean copy after a restart, a run that fails after a restart, and a VM that keeps running while its run waits.

### Steps in a repository

The repository in a VM is a normal `jj` repository with Git storage, on the disk of the VM. After each step that changes files:

1. Segno runs `jj commit` in the VM, then `sync`.
2. The host fetches the commit into its own copy of the repository. The finished steps survive if the disk of the VM is lost.
3. Segno saves the commit ID with the step. A later step can go back to it with `jj restore` or `jj new`.

A crash during a commit can leave empty files in `.git` and `.jj`, and `jj` then refuses to work. So after each later start of the VM, Segno makes the repository new before `onRestart`:

1. It deletes the empty files in `.git`, and deletes `.jj` and the Git index.
2. It sets `HEAD` to the commit of the last saved step and runs `jj git init --colocate`.

The files in the working copy stay as they are. The operation log of `jj` is lost, so `jj undo` cannot go back past a restart.

The file system of the repository uses the ext4 option `nodelalloc`, which makes this damage less likely.

### Later resources

- Locks between runs. A run keeps its lock while it waits for a person.
- Scratch directories.
- Containers.

## Guarantees

1. Segno never runs a step again after it saves the result of that step.
2. A step can run twice only if the worker stops before it saves the result.
3. A saved model reply or tool result is never requested again. A model request that a crash interrupts can run again.
4. A tool that is not marked as safe to repeat never runs twice for the same call.
5. A run always uses the bundle that it started with. If that bundle cannot run, the run stops and shows the reason.
6. Only one worker at a time works on a run.
7. The server starts a new worker for a run only after the old worker and its child processes have stopped.
8. A suspended run has no process. Its state is in the database.

## Architecture

The server and the workers are separate processes on one machine. They share one Postgres database.

| Part | Responsibility |
| --- | --- |
| CLI | Sends commands to the server and shows runs |
| Server | Accepts tasks and approvals, watches sources, saves bundles, starts workers, starts cleanup |
| Worker | Runs one bundle: the workflow, its services, its agents and Effect |
| Postgres | Holds tasks, the queue, runs, messages, resource records, bundles, step results and prices |

The user starts the server with `segno serve`. If Postgres is not available, the server does not start.

On NixOS, one module installs the server, Postgres and `segno-vmd`. The server is a service of the user, because its secrets are in the keyring of the desktop. Only `segno-vmd` runs as root. Postgres is the ParadeDB image in a rootless Podman container. It has no network. Its socket is in the runtime directory of the user, which no other user can open, so there is no password. Later sources connect to the server too.

The server has an HTTP API with JSON, built with `effect/http-api`. The CLI uses the typed client from the same definition. HTTP over a port also works when the server runs in a container.

| Command | Result |
| --- | --- |
| `segno setup` | Saves the token and the address of the database in the keyring |
| `segno key add <provider> <name>` | Saves an API key in the keyring, or replaces it |
| `segno key list` | Shows the names of the API keys |
| `segno key remove <provider> <name>` | Deletes an API key |
| `segno serve` | Starts the server |
| `segno check <name>` | Finds errors in a workflow without a run |
| `segno try <name> <input>` | Starts a trial with code that is not live |
| `segno deploy <name>` | Makes a workflow live |
| `segno submit <name> <input>` | Starts a run of a live workflow. With `--again`, it also repeats work that is done. `--key <provider>=<name>` chooses an API key, also for `segno try` |
| `segno board` | Opens the live board in the browser |
| `segno status [id]` | Shows one run, or the runs in progress and the last ended runs |
| `segno run pause <id>` | Finishes the current work, then starts nothing new |
| `segno run resume <id>` | Continues a paused run |
| `segno run drain <id>` | Lets the workflow finish its current work and end |
| `segno run cancel <id>` | Ends a run after its current step |
| `segno run stop <id>` | Ends a run and interrupts its current step |

`segno deploy` refuses a workflow with type errors. `segno try` does not check types, so that an author can test early. There is no command to approve a run or to change its cost limit, because the owner does this on the live board.

### Settings

Three settings are secrets: `SEGNO_TOKEN`, `SEGNO_DATABASE_URL` and `SEGNO_API_KEYS`. They are in the keyring of the desktop, and all commands read them from there. `segno setup` creates the token and asks for the address of the database. `segno key` changes the API keys, which are one JSON object with the providers, names and keys. The keyring cannot list its entries, so all API keys are in one entry. `SEGNO_RADIUS_API_KEY` from an earlier version still counts as the key `radius/default`. Segno never writes a secret to a plain file.

A variable of the environment has priority over the keyring. If `SEGNO_TOKEN` is in the environment, Segno does not use the keyring at all, because a server without a desktop has none. All other settings come only from the environment. `SEGNO_URL` is the address of the server for the commands, by default `http://127.0.0.1:4747`.

A locked keyring looks empty to a program that reads it. `segno setup` and `segno key` therefore first write a test entry, so that the desktop asks the user to unlock the keyring. Otherwise they could replace good secrets.

The keyring protects the secrets on disk and in backups. Each program of the user can still read them while the keyring is unlocked.

### Engine

Segno uses the cluster workflow engine of Effect with its Postgres storage. The engine runs in the worker. Each worker loads only its own run, because the run ID is the shard group of the workflow.

The server has no workflow code. To approve or cancel a run, it registers a stub workflow with the same name and shard group. Without the stub, Effect saves the message where no worker reads it and reports no error. One function in `src/server/messages.ts` does this for all messages. The worker starts the workflow itself, from the input in the `runs` table.

Effect ignores a cancel for a run that has not started, and reports no error. The server therefore first saves the cancel in the `runs` table, and the worker reads it after the start. The relay in `src/server/run-relay.ts` then sends the message, also after a restart of the server.

Each external service has an interface, a real implementation and a fake. Unit tests and drafts of workflows use the fakes. See "Services" in [the coding guidelines](coding.md). Workflows define their data with the `Schema` module of Effect.

### Server and workers

The server and the workers communicate through tables. `LISTEN/NOTIFY` only wakes a process earlier. Each process also polls, because Postgres does not keep notifications for a process that is not connected.

Each message has an ID, and the receiver ignores an ID that it already handled. The server saves an approval before it starts a worker, so a crash cannot lose the approval.

A bundle contains the code of its worker, so an old bundle must work with a new server. These parts are the contract between them:

- **Columns of `runs`:** `id`, `workflow`, `input`, `status`, `result`, `failure`, `ended_at`, `cancel_requested`, `cost_limit`, `event_count`, `parent_id`, `is_paused`, `can_drain` and `drain_requested`.
- **Other tables:** `approvals`, `run_events`, `model_requests`, `cost_limit_checks`, `virtual_machines`, `child_runs`, `child_run_waits`, `runs_v1_messages` and `runs_v1_replies`.
- **Lock:** the advisory lock `segno/run/<id>`.
- **Signals:** `approval/<name>`, `cost-limit/<check>` and `child-run/<check>`.
- **Environment variables:** `SEGNO_RUN_ID`, `SEGNO_DATABASE_URL`, `SEGNO_VMD_SOCKET`, `SEGNO_ANTHROPIC_API_KEY`, `SEGNO_RADIUS_API_KEY`, `PATH` and `HOME`.
- **Modes, the first argument of the program:** `describe`, `work-key` and `run`. The first two write their answer as JSON on the last line of stdout. `work-key` reads the input as JSON from stdin.
- **Exit codes of `run`:** 0 if the run ended, waits or is paused, 3 if another worker has the run. Each other code is a crash.

A change can only add to the contract. A new column needs a default value, because an old bundle does not write it. A new variable or a new mode must be optional. Never remove, rename or change the meaning of a part that a saved bundle uses.

### Run data

Effect creates and writes the tables for runs, steps and signals. Segno has its own tables for tasks, resources, bundles and prices.

- The run tables have a prefix with a layout version. If an Effect upgrade changes the tables, new bundles use a new prefix and old bundles keep their tables.
- To know if a run can continue, Segno reads the message table of Effect. This table is not a public API, so only one module reads it.
- After each worker exit, the server checks if the run has new messages. An approval can arrive while the worker exits.

A worker takes an advisory lock for its run and stops if it loses the lock. It can still write until its process ends. The server therefore starts a new worker only after the old one has stopped.

Each run has its own process, and not a fiber in one shared process, for these reasons:

- The kernel can stop a run that does not respond.
- A crash or a memory leak affects one run.
- A process loads one bundle, so runs with different versions do not mix.
- A run gets only the secrets that it needs.

A worker uses fibers inside its own run, for example for two reviewers at the same time.

Each worker runs in its own PID namespace, so the server can stop the worker and its child processes together. A process group is not enough, because a command can move to a group of its own. PID namespaces exist only on Linux. They work in a Docker container with the default security profile, but only if the worker does not mount its own `/proc`.

The worker is process 1 of its namespace, and the kernel ignores a `SIGKILL` that process 1 sends to itself. A worker that must stop calls `process.exit`.

The server counts the crashes since the last saved step, and fails the run after five.

### Run events

The table `run_events` is the history of each run. It has the start, the crash and the end of workers, the start and the end of steps, requests and tools, the approvals, the cost limit and the logs. The API returns the events after a number, so a client can continue where it stopped.

- Events are for people and clients. Segno never reads them to continue a run.
- The events of one run have the numbers 1, 2, 3 and so on, without gaps. The database gives the number while it locks the run, so a client that asks for the events after a number misses none.
- Events have no prompts and no results of tools, because the saved steps have them. An error or a log can contain such text.
- A replay does not record the events of saved steps again. After a crash during a step, the history has two starts of that step.
- A log that a workflow writes outside a step appears again after each replay.
- Segno saves logs every 200 milliseconds, so a log can appear after a later event. A crash can lose the logs of this time.

### Live board

The server has a web page for the owner. It shows what each run does and did.

- The page asks the API again a short time after each answer. It does not use a stream, because the same request also continues after a lost connection or a restart of the server. Without an open page there are no requests.
- The page of a run shows its steps, requests and tools as activities. If the worker crashes, starts again, or the run suspends or ends, no end arrives for a running activity. The page then shows it as interrupted, without a duration.
- Below the current activity, the page shows the [widgets](#widgets) of the workflow.
- The page shows the conversation of each agent. The API builds it from the saved steps, so a conversation is also there after the run ended. A part in an unknown format appears as JSON.
- On the page of a run, the owner can approve, raise the cost limit and use the [controls](#control-of-a-run). Pause and resume need no confirmation, because the owner can undo them. Each other action needs one. It shows the workflow, the run, its status, its cost and its limit, and never text from an agent.
- `segno board` opens the page signed in, so the owner never sees the token. The link has a code that works once, for one minute. The page exchanges the code for the token and removes the code from the address. The browser keeps the token in `localStorage`, and the page sends it as a bearer token. A cookie is not safe here, because browsers send it to all ports of `127.0.0.1`.
- All text from the API enters the page as text and never as HTML. The page has no links from this text. The content security policy of the page allows only its own files and requires trusted types. Its one policy, `solid`, is for the templates that the compiler of Solid writes.
- The left side lists the runs, each child run below its parent. The right side shows one run: what it does now, and a timeline with one row for each step and each question to an agent. A row opens the conversation.
- The page uses Solid, because it updates each second and must keep the focus, the selected text and the open rows. It does not use the Effect client, which makes the script almost three times as large.
- The server builds the script when it starts, so there is no build step.

Segno uses ParadeDB as its Postgres server. The first version uses only standard Postgres features. Search over old conversations can use ParadeDB later.

Segno does not use Redis, because Postgres covers the queue and the notifications.

## Trust

- The user who runs the CLI is trusted and can start any workflow.
- Each request to the API needs a token. The server does not start without one. The files of the live board are public and contain no data.
- The server listens on `127.0.0.1` by default. In a container, the settings must change the address. Segno does not encrypt connections, so a remote CLI needs a tunnel or a proxy with TLS.
- A live workflow is trusted code, because the user approved it. A draft of an agent is not trusted and runs only in a sandbox. Drafts wait until this sandbox exists.
- A build, a deploy and a trial run code with all permissions of the user. A run, live or trial, also has the address of the database. Nothing here protects against hostile code, so use them only for code that you trust.
- Agent answers are not trusted. Segno validates each answer against its schema. If an agent reads text from other people, such as an email, code decides who gets the result.
- Repository content can contain instructions that attack an agent. Each agent gets only the tools that its role needs.
- Text from a file or a website never gets the role of the user through a fold. The summary stays in a call of the agent, and a suggestion contains only numbers of turns, their sizes and fixed rules.
- A directory is not a security boundary. The `bash` tool of an agent therefore always runs in a sandbox, see [the roadmap](roadmap.md#sandbox).

A source with input from other people, such as GitHub issues, needs an authorization rule before Segno supports it. An email can start only the workflow that the settings name for it.

## Risks

| Risk | Response |
| --- | --- |
| The workflow, cluster and AI modules of Effect are unstable | Pin exact versions. Keep each integration in one folder. Run the worker tests before an upgrade. |
| An Effect upgrade changes the run tables while old runs are unfinished | Give each layout its own table prefix. Not tested yet. |
| Segno must write its own agent loop and compaction | Start with a small set of tools. Compaction uses a design that others have tested, and an experiment compares it with the full context. |
| A package does not work inside a bundle | Effect works, see [Spikes](#spikes). Packages with native or WebAssembly files are not tested. |
| The price list is wrong or not available | Save the cost with each reply, so a new list does not change it. Keep the last prices if a download fails. |
| A new server does not work with an old bundle | Keep the shared tables small and compatible. Stop the run with a clear reason. |

## Spikes

The code of the spikes is deleted. It is still in the history: `jj file show -r lkstouyl <path>` shows a file, and Git has the same commit as `950bfa9d`. Each folder has a README with the result.

1. pi-durable can store runs in Postgres: `spikes/postgres-storage`.
2. A bundle runs as a separate process: `spikes/bundle`.
3. Effect workflows can run on pi-durable: `spikes/workflow-engine`.
4. Segno can run on Effect only: `spikes/effect-stack`.

Spike 4 replaced the approach of spikes 1 and 3. One system saves all state, and Segno needs no storage or engine of its own. If Effect fails later, spikes 1 and 3 show a way back.

## Open questions

1. How long does Segno keep the data of ended runs and unused bundles?