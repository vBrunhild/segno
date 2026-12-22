---
# segno-mnsvl
title: 'Spike 2: run a bundle as a separate process'
status: completed
type: task
priority: high
created_at: 2026-12-22T19:36:33Z
updated_at: 2026-12-22T19:49:30Z
---

Prove that one `Bun.build` file can contain Effect and pi-durable.

- [x] Start the bundle from a directory without `node_modules`
- [x] Run an agent tool inside the bundle
- [x] Get the same hash for two builds of the same source

## Summary of Changes

The spike works. The code and its tests are in `spikes/bundle`. Run them with `bun test spikes/bundle`.

- One file of 1.4 MB contains Effect, `effect/workflow`, pi-durable, its SQLite storage and the coding tools.
- The bundle ran a workflow whose agent used `write` and `bash`. The model was fake.
- The lazily loaded code of the Anthropic provider is in the bundle. It reached a local test server.
- The hash is the same for two builds, and for a build from another directory.

## Limits

- The bundle does not contain Bun or the programs that tools start, such as `bash` and `git`. An old bundle runs with the versions installed on the machine.
- The hash was tested with one Bun version. Another version can produce different output, and so a different hash, for the same source.
- Packages with native or WebAssembly files were not tested. pi-durable's optional image processors use WebAssembly.
- The workflow used Effect's in-memory engine. Suspension and restarts belong to spike 3.
