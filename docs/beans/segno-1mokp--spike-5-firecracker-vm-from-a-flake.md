---
# segno-1mokp
title: 'Spike 5: Firecracker VM from a flake'
status: completed
type: task
created_at: 2026-12-23T00:47:03Z
updated_at: 2026-12-23T00:47:03Z
parent: segno-3kyrb
---

Result: `spikes/micro-vm/README.md`.

- [x] A flake builds the VM
- [x] Copies restored from a snapshot have separate databases
- [x] The seed disk does not change

## Summary of Changes

The flake works. A copy answers its first query 1.1 to 2.0 seconds after the restore starts. The jailer, the network allowlist and a repository in the VM are not tested.
