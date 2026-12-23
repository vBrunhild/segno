---
# segno-lfx48
title: Sandbox for agent tools and drafts
status: in-progress
type: task
priority: normal
created_at: 2026-12-22T21:04:24Z
updated_at: 2026-12-23T01:17:10Z
parent: segno-3kyrb
---

Every agent with file tools or `bash` runs them in a sandbox. A draft of a workflow runs completely in a sandbox. See "Sandbox" in `docs/roadmap.md`.

- [x] Spike: can Bubblewrap do this on the host and in a Docker container? A mount of `/proc` failed in a container with the default security profile.
- [ ] Compare with one container for each request


- [ ] Add `bubblewrap` to `flake.nix`
- [ ] The server creates a cgroup for the tools before it starts the worker
- [ ] Limit memory, processes and time, each with a test
- [ ] Test: no network, no home directory, no file outside through a symbolic link
- [ ] Decide how to run without a mount of `/proc` in a container

Spike result: use Bubblewrap directly. It works on the host inside the worker namespace. In a default Podman container it works only without `--proc`. See "Sandbox" in `docs/roadmap.md`.

oh-my-pi has no released sandbox. Its closed pull request https://github.com/can1357/oh-my-pi/pull/18701 also used Bubblewrap on Linux, through Microsoft MXC. Its review found file reads that did not go through the sandbox.


- [ ] Proxy outside the sandbox with rules for host, IP range and port, off by default
- [ ] Refuse private and local addresses that a host name resolves to
- [ ] Save each allowed and refused connection as a run event
- [ ] Test: a program that ignores the proxy cannot connect

Shell: use the normal `bash`. The shell of oh-my-pi (`@oh-my-pi/pi-natives`) runs in the process of the agent and starts external programs as normal processes, so it does not replace the sandbox.



Decision: agents run in a Firecracker micro VM, not in Bubblewrap alone, because Bubblewrap shares the kernel of the host. The Bubblewrap items above are out of date. Results: `spikes/micro-vm/README.md`.

- [ ] Start Firecracker through `jailer`
- [ ] Set the clock after each restore
- [ ] Give each copy new random state before it creates secrets
- [ ] Replace the root test shell with a guest program that has narrow tools
- [ ] Update "Sandbox" in `docs/roadmap.md`
