# Segno

Segno runs workflows that hand work between agents and code. A workflow is a TypeScript program with [Effect](https://effect.website). A run continues after a crash or a restart, and you can follow it on a live board.

Segno runs on Linux and needs Postgres. Agents with a shell or files also need [segno-vmd](docs/design.md), which starts their virtual machines.

## Install

```bash
nix profile install <path of this repository>
segno setup
segno serve
```

`segno setup` asks for the address of the database and the API key of Radius. It saves them in the keyring of your desktop, together with a new token for the server.

On a machine without a keyring, set `SEGNO_TOKEN` (at least 16 characters), `SEGNO_DATABASE_URL` and `SEGNO_RADIUS_API_KEY` in the environment.

Open the live board from another terminal:

```bash
segno board
```

## Write a workflow

Segno finds workflows in `~/.local/share/segno/repositories/`. Each entry is a repository, as a clone or as a symlink:

```text
~/.local/share/segno/repositories/
  examples/              the repository
    shared/              optional code for several workflows
    package.json         optional packages
    workflows/
      Hello/
        main.ts          the workflow
```

The directory of a workflow has the same name as the workflow. This is a complete `main.ts`:

```ts
import { Effect, Schema } from "effect";
import { defineWorkflow } from "segno";

export default defineWorkflow({
  name: "Hello",
  description: "Greets a person",
  input: Schema.Struct({ person: Schema.String }),
  output: Schema.String,

  // Two inputs with the same text are the same work.
  sameWork: ({ person }) => person,

  run: ({ person }) => Effect.succeed(`Hello ${person}`),
});
```

Test it, make it live and start a run:

```bash
segno try Hello '{"person": "Ada"}'
segno deploy Hello
segno submit Hello '{"person": "Ada"}'
```

The full name of this workflow is `examples/Hello`. The short name works while only one repository has a `Hello`.

A workflow has all permissions of your user. Start only code that you trust.

## Commands

| Command | Result |
| --- | --- |
| `segno check <name>` | Finds errors without a run |
| `segno try <name> <input>` | Starts a run with code that is not live |
| `segno deploy <name>` | Checks a workflow and makes it live |
| `segno submit <name> <input>` | Starts a run of a live workflow |
| `segno status [id]` | Shows one run, or the runs in progress and the last ended runs |
| `segno cancel <id>` | Cancels a run |
| `segno board` | Opens the live board |

You approve runs and change cost limits on the live board.

## Set up an editor

The first `segno check` writes `~/.local/share/segno/tsconfig.json` with the types of Segno and Effect. An editor uses it if you open the repository through `~/.local/share/segno/repositories/`.

If you open the repository at another path, or if it has its own `tsconfig.json`, add this line to that file:

```json
"extends": "/home/<you>/.local/share/segno/tsconfig.json"
```

## Develop Segno

```bash
nix develop
bun install
bun run check
bun test src
```

`bun run fix` formats the code. `nix flake check` tests the package with real virtual machines. The [design](docs/design.md) explains how Segno works, and the [coding guidelines](docs/coding.md) how to change it.

Segno uses adapted text of [acp-kernel](https://github.com/ranxianglei/acp-kernel) and [billion-context](https://github.com/ranxianglei/billion-context), see [the third-party notices](THIRD_PARTY_NOTICES.md).
