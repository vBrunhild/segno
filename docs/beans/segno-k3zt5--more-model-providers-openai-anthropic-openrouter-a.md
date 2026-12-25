---
# segno-k3zt5
title: 'More model providers: OpenAI, Anthropic, OpenRouter and custom'
status: draft
type: feature
created_at: 2026-12-25T03:50:35Z
updated_at: 2026-12-25T03:50:35Z
---

Radius is the first provider, see "Model providers" in `docs/design.md`. Add others when a workflow needs them.

- [ ] OpenAI
- [ ] Anthropic
- [ ] OpenRouter
- [ ] Custom providers: a base URL, a key and one of the supported protocols
- [ ] The setting for the model of an agent also names its provider
- [ ] Each provider maps `promptCache` to what it supports
- [ ] Each provider passes the contract tests of the model service

A provider that reports only tokens needs the price list first (`segno-9m5tt`).
