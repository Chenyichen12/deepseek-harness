---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-17-team-products

English | [中文](2026-12-17-team-products.zh.md)

## Summary

Record confirmed Team file changes with their resource versions and producing task. Reads can select a version or producer. A denied resource request can suspend its worker.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-17-team-products
baseline: false
changes:
  - root: "event:team/resource-wait"
    previous: "2026-12-16-team-read-version"
    after: "41a2f3cbf1207ceab8bd59938f9e98e9217cb46479e5efee8885753c67dbdb49"
    decision: same-version
  - root: "event:team/resource-write"
    previous: null
    after: "493f4d0c878a22d7e2f6d705ded55b6378de1e3fcadf226f8bea4fcbd512aef6"
    decision: same-version
  - root: "event:team/task"
    previous: "2026-12-16-team-read-version"
    after: "ed94c82185f3fbf93a085ab6cbf6fff1f125412e09772ba2fd1f4a8ab4b25898"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Readers accept older tasks and waits without the optional selectors and suspension flag. An existing workspace starts at version zero with no inferred writer. Projection checkpoint 11 rebuilds older checkpoints from the Lead log. Older readers reject the required team/resource-write event. Their strict Team decoders also reject unfamiliar selectors and suspension fields, so they cannot grant access using a different version or ignore a suspension. The Session header remains at version 4.

<a id="verification"></a>
## Verification

The Agent Team projection, graph and service tests cover replay, invalid write sequences, version selection and cancelled waits. The headless CLI tests exercised suspension and automatic resumption in a single execution slot and two concurrent readers of one product.

<a id="dev-note"></a>
## Dev Note

None.
