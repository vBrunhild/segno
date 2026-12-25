---
# segno-9t1ae
title: Route workflow
status: scrapped
type: feature
priority: normal
created_at: 2026-12-22T23:18:06Z
updated_at: 2026-12-25T02:13:03Z
parent: segno-x8psi
blocked_by:
    - segno-pn75j
    - segno-ls46j
---

- [ ] Workflow catalog in the API: name, description and input schema
- [ ] Start a run from a workflow, and save which run started it
- [ ] `decide` picks a workflow, and an agent decides if it is not sure
- [ ] Send a message to an existing run


## Reasons for Scrapping

Segno is a workflow engine and does not choose the work. A router or an orchestrator agent can be a separate project that uses Segno. The workflow list moved to segno-2gkks. Starting a run from a workflow is segno-cadfj. Messages to a run have their own bean.
