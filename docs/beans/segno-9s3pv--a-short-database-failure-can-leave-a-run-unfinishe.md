---
# segno-9s3pv
title: A short database failure can leave a run unfinished
status: completed
type: bug
priority: high
created_at: 2026-12-25T18:22:45Z
updated_at: 2026-12-25T18:22:45Z
parent: segno-3kyrb
---

If the database rejects writes for a few seconds just as a step ends, the run can stay unfinished. A review reproduced it: a trigger rejected inserts into `runs_v1_replies` for 2.5 seconds as a tool ended, and the run had not ended after 40 seconds. The tool ran only once.

## Tasks

- [x] Reproduce it in `src/server/process-workers.test.ts`.
- [x] Find out if the worker still runs, and if a restart of the server frees the run.
- [x] Make the run continue without help from a person.

## Cause

Effect tries for about a second to save the result of a step. Then it drops the result, and the worker waits for it without end. The worker still runs, so nothing starts a new one.

## Summary of Changes

- The worker tries for about a minute to save a result. Then it stops, and a new worker continues from the saved steps.
- The other uses of the database that a run needs do the same: the request for an approval and the image of a VM.
