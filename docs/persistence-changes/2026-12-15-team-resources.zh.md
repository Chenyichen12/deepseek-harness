---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-15-team-resources

[English](2026-12-15-team-resources.md) | 中文

## 概述

团队任务记录创建者、拆分来源、阶段、输出、文件访问范围和派发状态。团队日志还记录待处理的资源变更和可包含里程碑的调度报告。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

当前读取器接受版本 2 的任务快照，将历史写入范围解释为目录前缀。未知的创建者和来源保持缺省。版本 3 区分新记录。旧版团队读取器拒绝不支持的任务版本，旧版会话读取器拒绝未知的必读事件。team-notice 标记调度器发出的普通文本，不授予权限。旧版消息消费方无需理解该来源即可展示文本。调度记录可保存写入热点阈值。未记录时，看板按五个写任务判断热点。未记录阶段、输出或计划的历史数据保留原有缺省状态。这些新字段不授予访问权限，也不改变任务前置依赖。

<a id="verification"></a>
## 验证

团队投影、持久化和任务板的 90 个测试通过，覆盖历史回放、检查点恢复、资源协商和带部分输出的任务恢复。

<a id="dev-note"></a>
## 开发备注

无。
