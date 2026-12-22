---
# segno-fr2vr
title: Gmail source
status: todo
type: task
created_at: 2026-12-22T23:18:06Z
updated_at: 2026-12-22T23:18:06Z
parent: segno-5qu7j
blocked_by:
    - segno-5e8in
    - segno-1004t
---

- [ ] Interface for a mailbox, with a real layer for Gmail and a fake layer
- [ ] Contract tests for both layers
- [ ] Read-only access, and refresh of the OAuth token
- [ ] Check how long a refresh token lives while the Google app is in testing mode
- [ ] Poll with `history.list` and save the position in the same transaction as the tasks
- [ ] Handle a position that is too old. Gmail then answers with 404.
- [ ] Tell the user when the access stops working
