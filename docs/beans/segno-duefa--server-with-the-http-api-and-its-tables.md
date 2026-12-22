---
# segno-duefa
title: Server with the HTTP API and its tables
status: completed
type: task
priority: normal
created_at: 2026-12-22T21:18:13Z
updated_at: 2026-12-22T21:21:15Z
parent: segno-5qu7j
---

See "Architecture" and "Trust" in docs/design.md.

- [x] Settings are parsed at the start, and a missing token stops the server
- [x] The server does not start without Postgres
- [x] Tables for tasks and runs
- [x] One effect/http-api definition for the server and the CLI client
- [x] Submit a task, list runs, show one run
- [x] A repeated request ID returns the same run
- [x] Rules choose the workflow, and a task without a rule is rejected with the reason
- [x] A request without the token is rejected



## Summary of Changes

- src/api.ts defines the HTTP API for the server and its clients.
- src/registry.ts holds the workflows and the rules. A rule that names a missing workflow stops the server.
- src/server/ has the settings, the tables, the logic for repeated tasks and the HTTP server.
- 15 tests run against a temporary Postgres. One of them sends 10 tasks for the same work at the same time and gets one run.
- A run stays "queued" for now. segno-9a2fo starts the workers.
- There is no command that starts the server yet. segno-brczd adds "segno serve".
