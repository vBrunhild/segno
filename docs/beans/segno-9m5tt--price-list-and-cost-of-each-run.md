---
# segno-9m5tt
title: Price list and cost of each run
status: todo
type: task
priority: normal
created_at: 2026-12-22T21:04:24Z
updated_at: 2026-12-22T23:41:15Z
parent: segno-3kyrb
---

See "Cost limit" in `docs/design.md`. Radius reports the cost of each reply, so the cost limit does not need the price list.

First, with Radius:

- [ ] Suspend a run at its cost limit
- [ ] Show the cost as incomplete when a request was interrupted

Before the first provider that reports only tokens, download prices from `https://models.dev/api.json` each day:

- [ ] Keep the last list when a download fails, and show its age
- [ ] Handle prices that depend on the context size
- [ ] Refuse a run when its model has no price
- [ ] Find the price of a write to the `long` prompt cache, because the list has only one cache write price
