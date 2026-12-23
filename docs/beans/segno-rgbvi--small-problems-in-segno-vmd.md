---
# segno-rgbvi
title: Small problems in segno-vmd
status: todo
type: task
created_at: 2026-12-23T04:09:52Z
updated_at: 2026-12-23T04:09:52Z
---

Found in the review of the first version of segno-vmd (repository `segno-vmd`). None of them blocks its use in tests.

- [ ] If Firecracker refuses the kernel at the first start, the copied disks stay. The next start then answers `restarted: true`. The README says that the copies are removed.
- [ ] If the flush after the rename in `src/disks.rs` `prepare` fails, the disks stay and the next start boots instead of restoring.
- [ ] `delete` flushes the disk while it holds the registry lock. A slow flush delays all other starts.
- [ ] If `accept` fails again and again, for example without free file handles, the loop fills the log.
- [ ] Several quick crashes can make systemd stop the restarts, because of its default start limit.
- [ ] No test covers the refusal of a `firecracker` file with another name.
- [ ] The README does not say that image files cannot be in `/var/tmp`.
