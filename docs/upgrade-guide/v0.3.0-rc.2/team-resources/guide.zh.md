---
kind: upgrade-guide
description: "团队任务要求声明读写资源，领取有冲突的任务会失败。"
---

# 声明共享任务资源

[English](guide.md) | 中文

## 变更

智能体团队根据文件和目录的读写声明推导任务顺序。即使尚未派工，消费任务也可能需要等待产出任务。释放任务后仍保留计划中的输出。使用团队工具或消费任务状态的调用方需要处理资源冲突、派发和失败状态。当前版本可读取版本 2 的历史任务，旧版团队读取器会拒绝版本 3 的任务。自动调度通过 `team_schedule_wait` 的结果交付需要负责人处理的事件。此前依赖 `team-notice` 消息或直接根据状态结束调度的脚本需要按顺序消费事件。

## 迁移

1. 将 `team_task_create` 的 `write_scopes` 改为 `writes`，每项形如 `{"kind":"path","type":"directory","path":"src"}`。即使没有资源也要传入空的 `reads` 和 `writes` 数组。使用相同字段编辑任务。 宿主创建或更新任务时也使用 `writes`。在 `TeamTaskView` 和工具结果中，用 `writes` 取代 `writeScopes`，用 `resourceBlockedBy` 和 `conflicts` 取代 `writeScopeWarnings`。
2. 需要在待执行的写入前读取时，在读取声明中指定 `"version":"current"`。默认读取等待计划中的输出。参见[读取版本记录](../../../persistence-changes/2026-12-16-team-read-version.zh.md)。
3. 在工具或程序访问新路径前用 `team_task_update` 主动申请。Worker 编辑默认等待授权，后续更新使用返回的修订号。如需立即收到 `TEAM_RESOURCE_CONFLICT` 再协商，请设置 `wait_for_resources: false`。处理 `dispatching`、`failed` 及进行中任务的 `suspended` 标志。
4. 使用 `team_graph` 核对执行顺序，用 `team_resource_list` 核对占用者。要移除输出，修改写入声明，或通过 `yield` 提交新声明并让出任务。负责人可通过 `team_schedule_start` 启动自动调度。
5. 若 `team_task_update` 因任务持有者正在运行而返回 `TEAM_TASK_BLOCKED`，请持有者自行修改读写声明、完成或让出任务。暂停派工不会停止运行中的 Worker。交接后先获取最新版本，再编辑、删除或改派任务。
6. 单独调用 `team_schedule_wait`。`inputPending` 为真时先处理外部输入。每次按 `event.kind` 和 `strategy` 处理一个事件，再次等待时核对 `event.sequence` 是否递增。收到 `schedule_review` 后验收输出，将本次结果的 `revision` 传给 `team_schedule_finish`。
7. 写入本地文件后，用 `team_resource_get` 核对资源版本和最近写入的任务。需要特定产物时，按确切版本或生产任务选择。旧会话从版本零开始。参见[产物记录](../../../persistence-changes/2026-12-17-team-products.zh.md)。
8. 构造 `TeamResourceView` 时提供 `version`。实现 `TeamResourceDefinition` 时添加 `parents`，从外到内列出随子项变更的容器。宿主集成移除原有的 `beginAccess` 和 `finish` 调用，在确认写入后调用 `recordWrites`。文件工具不再申请团队权限或发出 `fs/before-access`。
