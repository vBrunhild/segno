---
# segno-qonbn
title: ClassifyEmail workflow
status: todo
type: task
created_at: 2026-12-22T23:18:06Z
updated_at: 2026-12-22T23:18:06Z
parent: segno-5qu7j
blocked_by:
    - segno-fr2vr
    - segno-pn75j
    - segno-yho2c
    - segno-ekzqt
---

- [ ] The message ID is the idempotency key
- [ ] `decide` labels the email, and code decides if it sends a message
- [ ] Set the confidence limit with real emails that the user labelled
- [ ] Measure missed important emails separately from false alarms
