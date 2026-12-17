---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-17-team-products

[English](2026-12-17-team-products.md) | 中文

## 概述

记录团队已确认的文件变更、资源版本和生产任务。读者可以指定版本或生产任务，资源申请被阻塞时可挂起对应的 Worker。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

新读者兼容没有选择器和挂起标记的旧任务和请求。现有工作区从版本零开始，不推断历史写入者。投影检查点 11 从 Lead 的日志重建旧检查点。旧读者拒绝必需的 team/resource-write 事件，其严格的团队解码器也会拒绝未知的选择器和挂起字段，避免按错误版本授权或忽略挂起。Session 头版本保持为 4。

<a id="verification"></a>
## 验证

Agent Team 的投影、图和服务测试覆盖回放、无效写入序列、版本选择与等待取消。无界面 CLI 测试验证了单执行槽下的挂起与自动恢复，以及两个读者并发读取同一产物。

<a id="dev-note"></a>
## 开发备注

无。
