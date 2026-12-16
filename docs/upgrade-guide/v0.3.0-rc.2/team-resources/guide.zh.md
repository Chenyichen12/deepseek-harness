---
kind: upgrade-guide
description: "团队任务要求声明读写资源，领取有冲突的任务会失败。"
---

# 声明共享任务资源

[English](guide.md) | 中文

## 变更

智能体团队根据文件和目录的读写声明推导任务顺序。即使尚未派工，消费任务也可能需要等待产出任务。释放任务后仍保留计划中的输出。使用团队工具或消费任务状态的调用方需要处理资源冲突、派发和失败状态。当前版本可读取版本 2 的历史任务，旧版团队读取器会拒绝版本 3 的任务。

## 迁移

1. 将 `team_task_create` 的 `write_scopes` 改为 `writes`，每项形如 `{"kind":"path","type":"directory","path":"src"}`。即使没有资源也要传入空的 `reads` 和 `writes` 数组。使用相同字段编辑任务。
2. 需要在待执行的写入前读取时，在读取声明中指定 `"version":"current"`。默认读取等待计划中的输出。参见[读取版本记录](../../../persistence-changes/2026-12-16-team-read-version.zh.md)。
3. 处理 `dispatching` 和 `failed` 状态。收到 `TEAM_RESOURCE_CONFLICT` 时先联系占用者协商再重试。
4. 使用 `team_graph` 核对执行顺序，用 `team_resource_list` 核对占用者。要移除输出，修改写入声明，或通过 `yield` 提交新声明并让出任务。负责人可通过 `team_schedule_start` 启动自动调度。
