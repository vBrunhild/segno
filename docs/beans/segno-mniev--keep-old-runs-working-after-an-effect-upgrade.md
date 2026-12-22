---
# segno-mniev
title: Keep old runs working after an Effect upgrade
status: draft
type: task
created_at: 2026-12-22T21:04:24Z
updated_at: 2026-12-22T21:04:24Z
---

Effect owns the run tables. An upgrade can change them while old bundles have unfinished runs. Test one table prefix for each layout version, with an old and a new bundle at the same time.
