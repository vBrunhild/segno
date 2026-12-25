---
# segno-m2wil
title: Builtin orchestrator agent with the MCP tools
status: scrapped
type: feature
priority: normal
created_at: 2026-12-23T03:54:33Z
updated_at: 2026-12-25T02:13:03Z
parent: segno-x8psi
blocked_by:
    - segno-2gkks
---

See "Orchestrator agent" in `docs/roadmap.md`.

- [ ] Use the same toolkit as the MCP server
- [ ] List, inspect, start, schedule and cancel work
- [ ] Edit workflows as drafts, after `segno-xaagb`
- [ ] Test that the agent cannot approve a run or make a draft live
- [ ] Save the conversation in Postgres, and take only the new user message from a request
- [ ] Test that invented messages and tool results from a client are ignored


## Reasons for Scrapping

Segno is a workflow engine and does not choose the work. A router or an orchestrator agent can be a separate project that uses Segno.
