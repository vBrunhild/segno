---
# segno-2suud
title: Decide how the CLI connects to the server
status: draft
type: task
tags:
    - decision
created_at: 2026-12-22T19:36:33Z
updated_at: 2026-12-22T19:36:33Z
---

Open question 1 in `docs/design.md`. Only the user of the server may connect.

Options: a Unix socket with file permissions, or HTTP on localhost with a token.
