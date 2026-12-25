---
# segno-zt1wv
title: AG-UI endpoint for the orchestrator agent
status: scrapped
type: feature
priority: normal
created_at: 2026-12-23T03:54:33Z
updated_at: 2026-12-25T02:13:03Z
parent: segno-x8psi
blocked_by:
    - segno-m2wil
---

Use `AgUiServer.endpoint` and `AgUiServer.handler` of `effect/ai`. They are experimental.

- [ ] Add the endpoint to `src/api.ts`, with the same token check as the others
- [ ] Stream text, tool calls and errors as server-sent events
- [ ] Ignore instructions that the client sends
- [ ] Decide what happens to the agent when the client disconnects


## Reasons for Scrapping

Segno is a workflow engine and does not choose the work. A router or an orchestrator agent can be a separate project that uses Segno.
