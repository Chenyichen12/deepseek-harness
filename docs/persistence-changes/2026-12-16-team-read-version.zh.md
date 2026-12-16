---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-16-team-read-version

[English](2026-12-16-team-read-version.md) | 中文

## 概述

团队任务及等待中的资源申请允许为读取声明指定可选版本 `current`。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

未指定版本的读取仍指向原有文件和目录。恢复调度后，待执行的读取任务默认等待声明了写入的生产者。读取当前版本的任务排在待执行的写入之前。旧版团队读取器会通过严格校验拒绝陌生字段并停止任务板操作。当前读取器根据任务声明重建顺序，无需修改会话日志。

<a id="verification"></a>
## 验证

agent-team 投影测试覆盖无版本读取、当前版本读取、待处理的变更、丢弃版本 9 检查点及后缀回放与全量回放的一致性。团队测试覆盖共享读取、产出优先、冲突和释放。

<a id="dev-note"></a>
## 开发备注

无。
