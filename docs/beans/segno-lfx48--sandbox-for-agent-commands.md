---
# segno-lfx48
title: Sandbox for agent tools and drafts
status: in-progress
type: task
priority: normal
created_at: 2026-12-22T21:04:24Z
updated_at: 2026-12-23T01:53:05Z
parent: segno-3kyrb
---

Every agent with file tools or `bash` must use a Firecracker micro VM. A draft of a workflow runs completely in one. See "Sandbox" in `docs/roadmap.md` and the results in `spikes/micro-vm/README.md`.

Decisions:

- Firecracker instead of Bubblewrap alone, because Bubblewrap shares the kernel of the host.
- The root service `segno-vmd` starts each VM under `jailer`. Segno runs as a normal user.
- Each start is a normal boot. Snapshots can come later, see "Sandbox" in `docs/roadmap.md`.
- Agents use the normal `bash`. The shell of oh-my-pi runs in the process of the agent and is not a security boundary.

Spikes:

- [x] The VM runs two databases and a web server, and starts from a snapshot
- [x] Firecracker runs in a jail without rights on the host
- [x] The proxy allows only listed hosts and refuses private addresses
- [x] A program that ignores the proxy cannot connect

To build:

- [ ] The VM is a resource with acquire, release and cleanup after a crash
- [ ] An agent with file tools or `bash` does not compile or start without a VM
- [x] Replace the root test shell with a guest program that has narrow tools
- [ ] Limit memory, processes, disk and time, each with a test
- [ ] Rules for hosts, IP ranges and ports, off by default
- [ ] Save each allowed and refused connection as a run event
- [x] A separate user ID for each VM


Proposal for the life of a VM, not confirmed yet:

- The VM belongs to the worker and stops with it, so a suspended run still has no process.
- The handle of the resource is the directory with the write disks.
- The first start copies the write disks of the image. Each later start boots from the copies.
- Segno runs `sync` in the VM before it saves a step that changed files.


Decided (this replaces the proposal above):

- The VM stops with its worker. The write disks are the resource and stay until the release.
- After a restart, the VM boots from its disks and `onRestart` of the workflow runs. The same holds if only the VM stops.
- The worker stays a normal process outside the VM. For drafts, the worker later gets a VM of its own.
- [x] Spike: the VM stops when the worker is killed
- [ ] The server starts each worker in a systemd scope with limits for memory and processes
- [ ] Decide what replaces the systemd scope in a container
- [x] `RunVms` starts a VM through `segno-vmd`, saves its image ID and stops the VM with its scope
- [ ] Build a full test environment as an image directory for `segno-vmd import`
- [ ] Test Segno and `segno-vmd` together in a NixOS VM
- [ ] Wait until the services of the image are ready. After a restart, the guest program answers before the web application does (HTTP 502).
- [ ] Remove the root test shell from the image when the spike scripts no longer need it
