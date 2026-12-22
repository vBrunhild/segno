---
# segno-46c14
title: Decide how to run the same task again
status: completed
type: task
priority: normal
tags:
    - decision
created_at: 2026-12-22T19:04:01Z
updated_at: 2026-12-22T19:12:33Z
---

The example workflow uses `repo#issue` as its idempotency key. Effect derives the execution ID from that key. A second task for the same issue would then probably return the old run, also when the old run failed.

Options to discuss:
- Add an attempt number to the key.
- Let the user ask for a new run with a CLI flag.
- Allow a new run only when the old run has ended.

## Summary of Changes

Decided and added to `docs/design.md` under "Repeated tasks":

- A random request ID for each submission makes CLI retries safe.
- An active or suspended run is returned. A failed or cancelled run allows a new run. A succeeded run needs `--again`.
- Each new run gets an attempt number, which is part of the execution ID.
