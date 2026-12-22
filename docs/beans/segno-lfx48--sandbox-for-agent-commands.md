---
# segno-lfx48
title: Sandbox for agent tools and drafts
status: draft
type: task
priority: normal
created_at: 2026-12-22T21:04:24Z
updated_at: 2026-12-22T23:18:06Z
parent: segno-6m6ti
---

Every agent with file tools or `bash` runs them in a sandbox. A draft of a workflow runs completely in a sandbox. See "Sandbox" in `docs/roadmap.md`.

- [ ] Spike: can Bubblewrap do this on the host and in a Docker container? A mount of `/proc` failed in a container with the default security profile.
- [ ] Compare with one container for each request
