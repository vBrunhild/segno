---
# segno-9s3pv
title: A short database failure can leave a run unfinished
status: todo
type: bug
priority: high
created_at: 2026-12-25T18:22:45Z
updated_at: 2026-12-25T18:22:45Z
parent: segno-3kyrb
---

If the database rejects writes for a few seconds just as a step ends, the run can stay unfinished. A review reproduced it: a trigger rejected inserts into `runs_v1_replies` for 2.5 seconds as a tool ended, and the run had not ended after 40 seconds. The tool ran only once. The cause is not known.

## Tasks

- [ ] Reproduce it in `src/server/process-workers.test.ts`.
- [ ] Find out if the worker still runs, and if a restart of the server frees the run.
- [ ] Make the run continue without help from a person.
