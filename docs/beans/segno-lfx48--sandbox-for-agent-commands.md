---
# segno-lfx48
title: Sandbox for agent tools and drafts
status: in-progress
type: task
priority: normal
created_at: 2026-12-22T21:04:24Z
updated_at: 2026-12-23T01:41:56Z
parent: segno-3kyrb
---

Every agent with file tools or `bash` must use a Firecracker micro VM. A draft of a workflow runs completely in one. See "Sandbox" in `docs/roadmap.md` and the results in `spikes/micro-vm/README.md`.

Decisions:

- Firecracker instead of Bubblewrap alone, because Bubblewrap shares the kernel of the host.
- Bubblewrap makes the jail around Firecracker, because `jailer` needs root on the host.
- Agents use the normal `bash`. The shell of oh-my-pi runs in the process of the agent and is not a security boundary.

Spikes:

- [x] The VM runs two databases and a web server, and starts from a snapshot
- [x] Firecracker runs in a jail without rights on the host
- [x] The proxy allows only listed hosts and refuses private addresses
- [x] A program that ignores the proxy cannot connect

To build:

- [ ] The VM is a resource with acquire, release and cleanup after a crash
- [ ] An agent with file tools or `bash` does not compile or start without a VM
- [ ] Replace the root test shell with a guest program that has narrow tools
- [ ] Set the clock after each restore
- [ ] Start programs that create secrets after the restore
- [ ] Limit memory, processes, disk and time, each with a test
- [ ] Rules for hosts, IP ranges and ports, off by default
- [ ] Save each allowed and refused connection as a run event
- [ ] Try a separate user ID for each VM


Proposal for the life of a VM, not confirmed yet:

- The VM belongs to the worker and stops with it, so a suspended run still has no process.
- The handle of the resource is the directory with the write disks.
- The first start uses the snapshot. Each later start boots from the write disks.
- Segno runs `sync` in the VM before it saves a step that changed files.
