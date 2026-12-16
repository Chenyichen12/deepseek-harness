---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-16-team-read-version

English | [中文](2026-12-16-team-read-version.zh.md)

## Summary

Team tasks and deferred access requests accept an optional read version of `current`.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-16-team-read-version
baseline: false
changes:
  - root: "event:team/resource-wait"
    previous: "2026-12-15-team-resources"
    after: "1c313ebccfe115c233a7812a639597b53ba6aa1588c68d7b773210f2e62219d4"
    decision: same-version
  - root: "event:team/task"
    previous: "2026-12-15-team-resources"
    after: "b122b2788420b4c23438095ad6f0881b81c1b2cc3f498b1b6df3f6de10d5e08b"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Reads without a version still identify the same files and directories. When dispatch resumes, pending consumers now wait for declared producers by default. A current read precedes pending writes. Earlier Team readers reject the unfamiliar read field through strict validation and stop board operations. Current readers reconstruct the ordering from the task declarations without changing the Session log.

<a id="verification"></a>
## Verification

The agent-team projection tests exercise versionless and current reads, pending edits, a discarded version 9 checkpoint and suffix replay against full replay. The Team tests cover shared reads, producer order, conflicts and release.

<a id="dev-note"></a>
## Dev Note

None.
