---
# segno-xmn95
title: Send messages to runs through one function
status: todo
type: task
priority: normal
created_at: 2026-12-22T21:04:24Z
updated_at: 2026-12-22T21:18:13Z
parent: segno-5qu7j
---

The server has no workflow code. If it sends an approval without a stub workflow that has the shard group of the run, Effect saves the message where no worker reads it and reports no error. See `spikes/effect-stack/README.md`.

- [ ] One function sends start, approve and cancel, and always registers the stub
- [ ] The server checks for new messages after each worker exit
- [ ] Test an approval that arrives while the worker exits
