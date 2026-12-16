---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-15-team-resources

English | [中文](2026-12-15-team-resources.zh.md)

## Summary

Team tasks record their creator, split source, phase, output, file access and dispatch status. The Team log also records pending access changes and scheduler reports with optional milestones.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-team-resources
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "3eef912a4d59eeb7f14284d260dacf8b06b422aec0634d61fd4a675575f66f4c"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "42906d3ad19b43269c54f3b967ac4423dcdf83351e7df5e131a7392f7209bbf4"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "82172d9a49f3172eeb8f09e6610662bb6893258b0d282cb8ca2ba84a6f4ccfdf"
    decision: same-version
  - root: "event:team/resource-wait"
    previous: null
    after: "28ce6ba45ca62c09ad1e3548754b978326d23b9a9e716851fdb78a3d6a6e5c05"
    decision: same-version
  - root: "event:team/schedule"
    previous: null
    after: "65c46d9ae8c2bfa252f8a6b0d4e586b08c47b5241e4083428d91b5f4a7106a97"
    decision: same-version
  - root: "event:team/task"
    previous: "2026-11-02-team-task-owner-names"
    after: "5e09d107f7774dfd62e4741e7a7ea044d83382b7f944c5fb5a4fe4864e9f53c5"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "a48a4700a8b06c8b1823902a16aee964381b85b593d4a069a3d712f8a7e71555"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Current readers accept version 2 task snapshots and interpret legacy write scopes as directory prefixes. Missing creator and source data remain absent. Version 3 distinguishes the new records. Earlier Team readers refuse unsupported task versions, and earlier Session readers refuse unknown required events. The team-notice source attributes ordinary logged text to the scheduler and grants no permissions. Older message consumers can display that text without interpreting its new source. Saved schedules may include the writer threshold. When absent, the board uses five writers. Tasks without a phase or output and schedules without a plan retain those omissions. The new fields do not grant access or change task prerequisites.

<a id="verification"></a>
## Verification

The 90 tests in the Team projection, persistence and board suites passed, including historical replay, checkpoint recovery, resource negotiation and resuming tasks with partial output.

<a id="dev-note"></a>
## Dev Note

None.
