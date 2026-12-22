# Spike 2: run a bundle as a separate process

## Question

Can one JavaScript file contain a workflow and everything that it imports, and run as its own process?

## Why it matters

A run can wait for days, and the workflow source can change during that time. Segno therefore saves the code of each version and continues every run on the version that it started with. See "Workflow versions" in [the design](../../docs/design.md).

This only works if Effect and pi-durable run inside a bundle. If they do not, Segno must save the installed packages with each version.

## Answer

Yes. The tests in `bundle.test.ts` build each bundle with `Bun.build` and run it from a temporary directory without `node_modules`.

| Test | What it proves |
| --- | --- |
| Runs a workflow whose agent uses tools | Effect, `effect/workflow`, pi-durable, its SQLite storage and the coding tools work in one file |
| Contains the lazily loaded code of a real provider | The bundle includes code that pi-ai imports only when it is needed |
| Has the same hash for the same source | The hash can be the version. It does not depend on the directory of the source |

## Files

- `entry.ts`: a workflow with one step. The step asks an agent that uses `write` and `bash`. The model is fake.
- `provider.ts`: one request to the Anthropic provider. The test sends it to a local server.
- `bundle.test.ts`: the tests.

Run the tests from the root of the repository:

```bash
bun test spikes/bundle
```

## Limits

- The bundle does not contain Bun or the programs that tools start, such as `bash` and `git`.
- The hash was tested with one Bun version, 1.4.5. Another version can produce a different hash for the same source.
- Packages with native or WebAssembly files were not tested.
- The workflow uses Effect's in-memory engine. Suspension and restarts belong to spike 3.

The code is throwaway. It shows that the approach works and is not the start of the real worker.
