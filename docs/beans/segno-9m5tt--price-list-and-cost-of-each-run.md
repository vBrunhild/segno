---
# segno-9m5tt
title: Price list and cost of each run
status: completed
type: task
priority: normal
created_at: 2026-12-22T21:04:24Z
updated_at: 2026-12-22T23:41:15Z
parent: segno-3kyrb
---

See "Cost limit" in `docs/design.md`. Radius reports the cost of each reply, so the cost limit does not need the price list.

First, with Radius:

- [x] Suspend a run at its cost limit
- [x] Show the cost as incomplete when a request was interrupted

Before the first provider that reports only tokens, download prices from `https://models.dev/api.json` each day:

- [x] Keep the last list when a download fails, and show its age in the log
- [x] Handle prices that depend on the context size
- [x] Stop a run before its first request when its model has no price
- [x] Find the price of a write to the `long` prompt cache: twice the input price, from the documentation of Anthropic
