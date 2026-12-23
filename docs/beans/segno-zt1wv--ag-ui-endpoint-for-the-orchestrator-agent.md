---
# segno-zt1wv
title: AG-UI endpoint for the orchestrator agent
status: draft
type: feature
created_at: 2026-12-23T03:54:33Z
updated_at: 2026-12-23T03:54:33Z
parent: segno-x8psi
blocked_by:
    - segno-m2wil
---

Use `AgUiServer.endpoint` and `AgUiServer.handler` of `effect/ai`. They are experimental.

- [ ] Add the endpoint to `src/api.ts`, with the same token check as the others
- [ ] Stream text, tool calls and errors as server-sent events
- [ ] Ignore instructions that the client sends
- [ ] Decide what happens to the agent when the client disconnects
