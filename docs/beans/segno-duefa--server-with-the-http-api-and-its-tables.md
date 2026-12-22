---
# segno-duefa
title: Server with the HTTP API and its tables
status: todo
type: task
created_at: 2026-12-22T21:18:13Z
updated_at: 2026-12-22T21:18:13Z
parent: segno-5qu7j
---

See "Architecture" and "Trust" in docs/design.md.

- [ ] Settings are parsed at the start, and a missing token stops the server
- [ ] The server does not start without Postgres
- [ ] Tables for tasks and runs
- [ ] One effect/http-api definition for the server and the CLI client
- [ ] Submit a task, list runs, show one run
- [ ] A repeated request ID returns the same run
- [ ] Rules choose the workflow, and a task without a rule is rejected with the reason
- [ ] A request without the token is rejected
