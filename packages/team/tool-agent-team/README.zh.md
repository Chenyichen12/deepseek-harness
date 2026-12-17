---
description: "为开启 Team 的 Session提供任务板工具和共享任务指导。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-agent-team

[English](README.md) | 中文

## 概述

此包让 subagent（子智能体）树中的每个 agent 创建、认领并完成共享任务。它添加任务 schema 和共享任务板指导。普通 subagent 控制工具负责发现、通信、中断和收件箱等待。基础 bundle 加载服务与工具；新 Session 默认关闭 Team 模式。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

仅当某个 Agent 的根 Session 开启 Team 模式时，才会向该 Agent 提供 Team 工具。提示词提供方在求值时读取同一选择。普通 subagent 控制工具始终可用。

模型需要共享任务板时，将此包与 `@deepseek-ai/dsh-agent-team` 一起挂载。根和后代接收相同的任务 schema 和任务策略。

### 何时选择

只要挂载了 Team 领域包且模型需要使用任务板，就选择本包；没有它时，只能通过 `ctx.agentTeams` 访问任务板。teammate 通过标准 `subagent`、`subagent_fork`、`send_message`、`list_agents` 与 `interrupt_agent` 工具创建和联系，因此组合还需要 `@deepseek-ai/dsh-tool-subagent` 与 `@deepseek-ai/dsh-tool-subagent-control`。

### 最小工作示例

本插件不接受配置；按照 [agent-team 配置](../agent-team/README.zh.md#smallest-working-setup)，把它挂载在 Team 领域包旁边：

```yaml
- id: tool-agent-team
  name: '@deepseek-ai/dsh-tool-agent-team'
```

设置 `interrupt`、`freshProvider` 或 `forkProvider` 的配置行不会激活，dsh 会在启动警告中指出该键。[升级指南](../../../docs/upgrade-guide/v0.2.1-rc.2/agent-team-subagents/guide.zh.md)把已移除的工具与键对应到替代方式，生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-agent-team)记录空配置。

让 Lead 启动子代理审查差异、创建审查任务并等待结果。`description` 说明子代理的工作；返回的名称用于寻址。

### 模型能做什么

任务工具补充普通 subagent 控制工具：

- **管理任务板**——`team_task_create`、`team_task_list`、`team_task_get` 与 `team_task_update` 添加、浏览、读取与更新共享任务。
- **等待收件箱输入** — `wait_agent` 属于 `@deepseek-ai/dsh-tool-subagent-control`，无需此包即可使用。
- **创建和联系队友**——`subagent`、`subagent_fork`、`send_message`、`list_agents` 和 `interrupt_agent` 来自子代理工具包，本包不修改它们。

任务 `owner` 参数接受 `list_agents` 显示的名称：`lead`、完整名称（例如 `reviewer/checker`）或 Session id。任务结果以 `owner` 报告该名称；所有者没有名称时报告其 Session id；`unowned: true` 筛选没有所有者的任务，`unowned: false` 筛选已分配任务。`owner` 和 `unowned` 筛选不可同时使用。Team 服务以 `ownerId` Session id 授权所有者，并在分配时将完整名称保存到 `ownerName`。根可将任务改派给自己或任意可达且可继续执行的后代。历史名册记录不授予权限。若 Worker 仍在运行，Lead 变更其资源、改派、释放、完成或删除任务时会收到 `TEAM_TASK_BLOCKED`。用 `send_message` 请求交接，Worker 让出任务后再读取最新版本。其他 agent 自行认领就绪任务。更新会检查归属和修订。

自动派工进入执行态的第一个版本时，`team:grant` 运行时上下文为 Worker 提供自己的 `task_id`、`expected_revision`、`reads` 和 `writes`。派工尚未完成、任务已修改或完成、存在交接记录时均不提供。授权缺失或过期时，使用 `team_task_get`。每次更新任务仍会校验版本号。

确定范围后，每项可独立交付的工作立即发一个任务，在描述中注明适用的用户约束。多个任务可以声明同一路径，所有执行槽都已占满时也能发布。Team 模式下，委派和工作流提示会引导智能体通过看板发布普通并行任务。关闭 Team 模式后恢复原提示。

计划大幅变化时，可先暂停新派工。用 `set_dependencies` 调整显式依赖，删除过时的待执行任务，发布替代任务，并更新相关任务的 `phase` 以匹配新计划。用 `team_graph_plan` 批量预演和应用待执行任务的资源变更，再传入新 `plan` 恢复调度。运行中的 Worker 继续持有资源，直到主动释放或让出任务。

创建任务时传入 `reads` 和 `writes`，每项形如 `{"kind":"path","type":"file","path":"src/index.ts"}`。目录使用 `directory`。多个任务可并行读取同一资源。默认读取计划生成的结果。如需在待执行的写入之前读取现有内容，给这一项读取声明加上 `"version":"current"`。依赖图自动推导这些前置任务并通过 `resourceBlockedBy` 返回。使用 `blocked_by` 补充其他执行顺序，使用 `parent_task_id` 记录子任务来源。

要消费指定文件的产物，在读取声明中加上 `"producer":"task-1"` 或 `"version":1`。用 `{"id":"path:src/index.ts"}` 调用 `team_resource_get` 可以查到版本和写入任务 ID。输入不可用时，先检查 `versionIssues` 再调整计划。详见[资源顺序](../agent-team/README.zh.md#resource-graph)。

使用 `team_task_update` 的 `edit` 操作替换列表，省略列表保留原值，传入 `[]` 清空。申请发生冲突时，Worker 自动等待并归还执行槽。需要主动协商时，设置 `wait_for_resources: false` 以立即获取冲突。若要让出整个任务，可用 `yield` 提交修订后的声明和 `output` 交接说明。

团队启动提示要求智能体在直接访问或通过命令访问新输入和输出前先申请资源。文件和搜索工具不会扩展声明或挂起 Worker。本地 `write`、`edit`、`apply_patch` 或 `str_replace_editor` 确认变更后，插件报告实际写入，不改变任务修订号。智能体只有一个运行中任务时，未声明的输出也计入该任务。持有多个任务时，只有写入声明唯一匹配的任务才能确定为产出者。

启动调度或处理完事件、消息后，如果调度仍在运行且没有需要立即处理的事项，Lead 单独调用 `team_schedule_wait`。[Team 服务](../agent-team/README.zh.md) 每次交付一个事件及其 `event.kind` 对应的策略。没有可交付的事件时，调用会挂起。Lead 参考 `strategy.action` 和 `strategy.tools` 处理完当前事件后再等待。用户输入或成员私信会让等待返回 `inputPending: true`，队列中的事件保持不变。Lead 收到 `schedule_review` 并核对产出后，才能用返回的 `revision` 调用 `team_schedule_finish`。

发生 `resource_hold_review` 事件时，`team_graph` 显示谁在占用资源以及可解除阻塞的任务数（`unlocks`）。任务可选的 `hold` 字段标出优先级最高的一项资源。`heldMs` 表示占用时长，`waiting` 统计当前不同的等待任务数，`oldestWaitMs` 表示最长的持续等待时长，`waiterMs` 表示这些任务的等待时长总和。`reviewed` 表示调度器已将该事件加入队列。

使用 `team_graph_plan` 比较 `gainedReady`、`lostReady` 和 `cyclicTasks`。预演默认模拟执行中的任务让出资源并重新排队。在 `changes` 中为执行中的任务设置 `keep_running: true`，可模拟持有者释放部分资源后继续工作。例如，持有者发布稳定模块后可继续编写测试，其他任务可以同时使用该模块。请持有者先停止访问要释放的资源，再用 `edit` 缩小声明范围。只有 Lead 可以提交 `apply: true`，且只可修改待执行任务，不能传入 `keep_running`。

`retryableEdits` 中的申请和新就绪任务分别统计。阻塞解除后，挂起的 Worker 自动重试。用 `reblockedEdits` 查看其他哪些 Worker 的申请会再次受阻。预演不会预留资源。

### 成功与失败的表现

任务工具返回单个任务视图或分页结果。每个任务视图包含 `reads` 和 `writes`。`resourceBlockedBy` 表示尚未满足的资源依赖，`conflicts` 列出冲突资源和持有者。版本过期、未获授权的操作和未就绪的任务会返回错误。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释适配器背后的设计决策并指出实现它们的代码位置；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

适配器建立在四项承诺之上：

- **按 Session 选择工具。** 适配器为根 Session 已开启 Team 模式的每个 Agent 添加共享任务工具；服务在调用时解析树权限。
- **一个工具族。** Team 不注册消息、列表或中断工具；标准 subagent 工具同样服务 Lead 与 teammate。
- **声明式结果，紧凑 JSON。** 每个工具都声明完整结果 schema，并把该值渲染为紧凑 JSON，因此编译器会对照向模型承诺的结果检查 `execute`，任何结果都不会在缩进上消耗 token。
- **领域掌握裁决权。** 工具委托给 `ctx.agentTeams`，后者强制执行 Lead 权限与 revision 校验；适配器不添加更弱的路径。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口、已移除键拒绝、Team 策略，以及按 Agent 提供的任务工具 |
| [`src/file-products.ts`](src/file-products.ts) | 执行后报告已确认的本地文件变更 |

### 策略与工具

一次插件注册提供动态的 `team:policy` 段落，以及 `ctx.tools` 所引入 `AgentToolRegistry` 中的任务工具。该段落和每个 Agent 的工具集合都跟随该 Agent 根 Session 的选择，包括 fork 子级。根不可用时禁用 Team 工具与指导。树权限从 `ctx.subagents.rootOf(agent)` 派生；在 `ctx.agentTeams` 中任务负责人保留为 Session id。所有者参数通过 `ctx.subagents.resolveName()` 解析，解析不授予权限。结果以 `owner: ownerName ?? ownerId` 取代保存的 `ownerId` 和 `ownerName` 字段。展示任务或编辑其内容无需读取后代目录。身份、发现、通信和收件箱等待属于 [subagent 控制工具](../../subagent/tool-subagent-control/README.zh.md)，切换 Team 模式时归属不变；开启 Team 模式只会去掉其中的结果汇报要求。subagent 运行时负责投递最终结果。

### 按作用域注册与拆除

插件在 Agent 创建、fork 或恢复时设置其任务工具；子级在 `subagent/start` 时加入其树时也会设置。除没有在线根的子级外，读取根的模式失败会使该 Agent 的创建失败。收到 `team/mode` Session 事件时以及 `agent/disposed` 之后，插件更新每个 Agent，因此根已消失的子级会失去这些工具；插件加载时也会更新已存在的 Agent。策略文本在提示词组装时求值。策略已准入后，禁用 Team 模式会追加撤销通知；卸载此插件会在下一次被接受的组装中追加退出通知。步骤运行期间被撤下的任务工具会使该步骤中尚未开始的调用以 `UNKNOWN_TOOL` 失败，任务操作在开始前还会检查当前模式。插件释放时由各注册所属的 effect 移除全部注册。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从领域服务逐步进入 subagent 控制工具与精确 schema。

- [agent-team 包](../agent-team/README.zh.md)——这些工具背后的 `ctx.agentTeams` 领域服务。
- [Agent Teams 子系统](../../../docs/subsystems/agent-team.zh.md)——持久 Team 类型与服务 API。
- [subagent 控制工具](../../subagent/tool-subagent-control/README.zh.md) — 通信、列表、中断和收件箱等待。
- [生成的工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-agent-team)——模型接收的每个工具 schema。

-----

<a id="model-experience"></a>
## 模型体验

### Team 策略 system prompt

#### 模型看到什么

每个 Team 成员的 system prompt 都包含一个 `team:policy` 段落；Lead 与每个 teammate 看到相同的文本：

##### Team 策略

```markdown
Agent Teams is available in this session. Default to parallel execution. Many agents can work in this workspace at once. Honor the user's scope, limits and requests for extra caution.

Use declared resources immediately. Before you or a program you run reads or writes any other workspace path, request it with team_task_update (action edit, task_id, expected_revision). Include search roots, script inputs and generated files. Send each changed reads or writes list in full, keeping paths still in use. Omit unchanged lists. Wait for the edit to succeed before using new paths. Use the returned revision for your next update.

Anyone can publish work immediately with team_task_create. Split by deliverable. Issue one call per distinct task in the same response. Keep briefs short. Include acceptance criteria and applicable user constraints on tools, scope and paths. Do not wait for approval, free slots or another task to finish before publishing in-scope work. Publish known producers before consumers, including work across milestones.

Declare narrow workspace-relative files or directories in reads and writes, including script outputs. Use [] for none. Readers share access. The scheduler orders producers before consumers and serializes overlapping writes. For a specific input, set producer to its task id or version to its exact number. Check team_resource_get for the latest version and writer. If the input was replaced, replan before reading it. Reserve blocked_by for other prerequisites.

As Lead, when outputs and paths are clear, publish tasks in your first response. Leave input inspection to the owners. Otherwise run discovery alongside known work. Start once with team_schedule_start and a concise goal. Add plan milestones only for useful decisions. When dispatch is active and you have no action to take, call team_schedule_wait alone. Do not poll workers or the board. If inputPending is true, address incoming messages. Otherwise use event.kind, strategy.action and strategy.tools to handle the current event. At each decision, publish newly independent work.

For a major plan change, pause dispatch with team_schedule_pause if affected tasks could start. Keep running owners in control of their access. Use team_task_update to redirect explicit dependencies and delete obsolete pending tasks. Publish replacements. Preview pending read/write changes together with team_graph_plan, then apply with current revisions and resume with team_schedule_resume and the revised plan. Only call team_schedule_finish after receiving schedule_review and verifying outputs.

Workers use the matching Team grant directly. If missing or stale, get the current assignment with team_task_get. Batch independent reads. Publish independent discoveries early with team_task_create and parent_task_id, even at the delegation depth limit. Continue your own work. Drop reads after last use. Publish stable outputs before releasing writes. A contested edit waits for access by default. To negotiate instead, set wait_for_resources to false and use send_message before escalating. Stop work on requeued tasks. Complete on the board with output and the latest revision. Message the Lead only for decisions.
```

#### Token 影响

该段落是每个 Team 成员每次请求的固定成本。

#### KV Cache 影响

该文本对 Lead 与每个后代都相同，并且在插件保持加载期间不会变化，因此它保持稳定的 system prompt 前缀，包括父级与其 `subagent_fork` 子级之间。加载或卸载插件会改变每个成员的 system prompt，并使其已缓存前缀失效。

### 任务工具 schema

#### 模型看到什么

成员共享[生成工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-agent-team)中的任务、资源和依赖图 schema。服务在成员提交计划或重新分配任务时检查权限。

#### Token 影响

这些 schema 是每次请求的固定开销。工具结果采用紧凑 JSON。`team_task_list` 每页最多返回 100 个任务。所有者名称通常比其取代的 36 字符 Session id 更短。

#### KV Cache 影响

Lead 还会收到调度控制工具，因此与 Worker 的工具列表不同。工具结果追加在可复用前缀之后。加载或卸载插件会改变每个成员的工具列表，并使其已缓存前缀失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制说明策略与工具无法为一支团队保证什么。它们是当前包约束，不是与其他协作方式的对比。

- **外部进程** — Shell 命令、生成器和远程主机需要显式声明资源。插件无法观察它们的每次读写。
- **任务权限需要在线根** — 工具可用不保证操作执行时调用者的根仍在线。
- **无 Web 控件** — 浏览器任务板展示不属于此运行时包。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
