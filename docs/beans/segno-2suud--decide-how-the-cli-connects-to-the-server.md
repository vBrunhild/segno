---
# segno-2suud
title: Decide how the CLI connects to the server
status: completed
type: task
priority: normal
tags:
    - decision
created_at: 2026-12-22T19:36:33Z
updated_at: 2026-12-22T20:19:04Z
---

Open question 1 in `docs/design.md`. Only the user of the server may connect.

Options: a Unix socket with file permissions, or HTTP on localhost with a token.

## Decision

HTTP API with JSON over a port, built with effect/http-api, so Segno also works in a container. Each request needs a token. The server listens on 127.0.0.1 by default.

## Summary of Changes

Updated docs/design.md.
