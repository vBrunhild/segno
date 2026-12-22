---
# segno-pn75j
title: Decide with a cheap model first
status: todo
type: task
created_at: 2026-12-22T23:18:06Z
updated_at: 2026-12-22T23:18:06Z
parent: segno-5qu7j
---

See "Decisions" in `docs/design.md`. Documentation of Jev: https://docs.typesafe.ai/introduction

- [ ] Interface for a decision model, with a real layer for Jev and a fake layer
- [ ] Contract tests for both layers
- [ ] `decide` asks a language model when the confidence is below the limit
- [ ] A failed request to Jev also goes to the language model
- [ ] Save the answer, the confidence and the model that decided
