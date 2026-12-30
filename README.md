# Segno

Segno runs workflows that hand work between agents and code. A workflow is a TypeScript program with [Effect](https://effect.website). A run continues after a crash or a restart, and you can follow it on a live board.

Segno runs on Linux and needs Postgres. Agents with a shell also need `segno-vmd`, a small root service that starts their virtual machines, and `/dev/kvm`.

## Install on NixOS

The module installs Segno, its database and `segno-vmd`. Add this repository to the inputs of your flake, and then the module to your system:

```nix
{
  imports = [inputs.segno.nixosModules.default];

  services.segno = {
    enable = true;
    user = "<you>";
  };
}
```

The module already contains `segno-vmd`, so remove an earlier import of its own module. After the rebuild, save the secrets once:

```bash
segno setup
```

It saves a new token for the server in the keyring of your desktop. The server starts with your desktop. After the first setup, it starts within 10 seconds. Then open the live board:

```bash
segno board
```

The log of the server is in `journalctl --user --unit segno`.

The database is [ParadeDB](https://www.paradedb.com), which is Postgres with search and vectors. It runs in a Podman container of your user, without root and without a network. The first start downloads its image of about 1.2 GB, and `journalctl --user --unit segno-postgres` shows the progress. Only you can open its socket, so it needs no password. The data is in `~/.local/state/segno/postgres`.

### Images for virtual machines

Import a directory with an `image.json` and give the image a name that workflows can use:

```bash
sudo segno-vmd import <name> <directory>
```

To change an image, import the new one with the same name. No restart is necessary. A virtual machine that already has disks keeps its old image.

The defaults allow 3 virtual machines at a time, each with at most 2048 MiB of memory and 2 CPUs. Change them with `maxVms`, `maxMemoryMib` and `maxCpus` in `services.segno-vmd`.

## Install only the program

```bash
nix profile install <path of this repository>
segno setup
segno serve
```

`segno setup` then also asks for the address of your Postgres database. On a machine without a keyring, set `SEGNO_TOKEN` (at least 16 characters), `SEGNO_DATABASE_URL` and `SEGNO_API_KEYS` in the environment. `SEGNO_API_KEYS` is JSON, for example `{"radius":{"default":"<key>"}}`.

## API keys

Agents need an API key of a model provider. A provider can have several keys with different names:

```bash
segno key add radius default
segno key add radius work
segno key add anthropic work
segno submit <name> <input> --key anthropic=work
```

A run without `--key` uses the key with the name `default`. If no key has this name, each run must choose one. `segno key list` shows the names, and `segno key remove` deletes a key. A new key needs no restart.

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
| `segno run pause <id>` | Finishes the current work, then starts nothing new |
| `segno run resume <id>` | Continues a paused run |
| `segno run drain <id>` | Lets the workflow finish its current work and end |
| `segno run cancel <id>` | Ends a run after its current step |
| `segno run stop <id>` | Ends a run and interrupts its current step |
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

### Test a change

You can test a change while the installed Segno runs. This starts Postgres in a container and the server from the source, on port 4748:

```bash
bun run dev
```

It has its own database and its own workflow repositories. Link a repository, and then use the commands of Segno through `dev:segno`:

```bash
mkdir -p .dev/segno/repositories
ln -s <path of your repository> .dev/segno/repositories/
bun run dev:segno try <repository>/<Name> '<input as JSON>'
bun run dev:segno board
```

Restart `bun run dev` after a change of the source. `bun run dev:stop` stops the database and keeps its data.

- The settings are in [dev.env](dev.env). A variable of the shell has priority.
- The server has no API key, so agents cannot spend money. To use real models, start it with `SEGNO_API_KEYS`, see [API keys](#api-keys).
- Virtual machines come from the installed `segno-vmd` and count towards its limit.

## License

Segno has the [MIT license](LICENSE). It uses adapted text of [acp-kernel](https://github.com/ranxianglei/acp-kernel) and [billion-context](https://github.com/ranxianglei/billion-context), see [the third-party notices](THIRD_PARTY_NOTICES.md).