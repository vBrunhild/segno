---
# segno-ms5tz
title: Durable resources with server cleanup
status: draft
type: feature
priority: normal
created_at: 2026-12-22T19:04:01Z
updated_at: 2026-12-22T23:41:15Z
parent: segno-3kyrb
blocked_by:
    - segno-1p9sz
    - segno-98hb0
---

Build `Resource` with checkouts as the only resource in the first version. See "Resources" in `docs/design.md`.

- [x] Delete the disks of VMs without the `Resource` API, in `src/server/vm-cleanup.ts`
- [ ] A setting for the retention, now fixed at 7 days
- [ ] Save a record before `acquire` runs, so that a crash cannot hide a resource
- [ ] Give `acquire` a stable key, so that a second call finds the existing resource
- [ ] Release at the end of the block or the run, or at the end of the retention
- [ ] Release with the bundle that created the resource, also after a cancelled run
- [ ] Try a failed `release` again, then show the resource as stuck in `segno resources`

## Modules to use

- `PersistedQueue` with its SQL store can run the release of resources. A release is safe to repeat, needs retries, and a final failure stays recorded. Not tested yet.
