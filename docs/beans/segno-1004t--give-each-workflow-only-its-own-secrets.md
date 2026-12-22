---
# segno-1004t
title: Give each workflow only its own secrets
status: todo
type: task
created_at: 2026-12-22T23:18:05Z
updated_at: 2026-12-22T23:18:05Z
parent: segno-5qu7j
---

A worker gets only PATH, HOME, the run ID and the database address today.

- [ ] A workflow names the secrets that it needs
- [ ] The server does not start a run when a secret is missing, and shows which one
