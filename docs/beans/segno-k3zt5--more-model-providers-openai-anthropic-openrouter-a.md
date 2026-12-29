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
- [x] Anthropic
- [ ] OpenRouter
- [ ] Custom providers: a base URL, a key and one of the supported protocols
- [x] The `model` that a workflow names also names its provider
- [x] Each provider maps `promptCache` to what it supports
- [x] Each provider passes the contract tests of the model service

A provider that reports only tokens needs the price list first (`segno-9m5tt`).

## Thinking after a fold

The Anthropic layer leaves out the thinking from before a fold, because Anthropic refuses it.

- [ ] Check with a real request if Claude models through Radius have the same problem

## Strict tools

A strict tool guarantees that the input of a tool call matches its schema. It does not guarantee that the model calls the tool.

Radius has the field `constrainedSampling: { type: "json_schema", strict: "prefer" | "require" }` for each tool. A test with `require` on 27 December 2026 gave:

| Model | Result |
| --- | --- |
| `claude-sonnet-5-5`, `claude-sonnet-5-6`, `claude-opus-5-6` | Error: "strict tools are unsupported" |
| `gpt-6.2-sol` | Accepted |

Segno does not send the field, because it has no effect for Claude. In strict mode, the format also makes each optional field required and lets it be `null`. The decoder of `answer` must accept that first.

- [ ] Send `answer` and the other tools as strict tools with a provider that supports it.
- [ ] Accept `null` for an optional field that the provider made required.
