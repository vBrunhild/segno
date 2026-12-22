---
# segno-xmn95
title: Send messages to runs through one function
status: completed
type: task
priority: normal
created_at: 2026-12-22T21:04:24Z
updated_at: 2026-12-22T22:07:08Z
parent: segno-5qu7j
---

The server has no workflow code. If it sends an approval without a stub workflow that has the shard group of the run, Effect saves the message where no worker reads it and reports no error. See `spikes/effect-stack/README.md`.

- [x] One function sends approve and cancel, and always registers the stub. The worker starts the run
- [x] The server checks for new messages after each worker exit
- [x] Test an approval that arrives while the worker exits


## Summary of Changes

`src/server/messages.ts` sends approve and cancel. The server rejects an approval that the run did not ask for. Effect ignores a cancel for a run that has not started, so the server also saves the cancel in the `runs` table.
