---
description: "在开启 Team 的 Session 中通过持久化共享任务板协调 subagent。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agent-team

[English](README.md) | 中文

## 概述

`dsh-agent-team` 为现有 subagent（子智能体）树添加持久化共享任务板。成员使用标准 subagent 工具发现和联系彼此。Team 提供比较并交换的任务归属更新。挂载 `dsh-tool-agent-team` 可提供任务工具。成员共享同一检出目录。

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

新 Session（包括普通分叉）默认关闭 Team 模式。参见[会话模式升级指南](../../../docs/upgrade-guide/v0.2.1-rc.2/session-team-mode/guide.zh.md)。在根 Session 的模型与推理等级菜单中打开**使用智能体团队**。关闭开关后，整棵树的后续步骤不再显示 Team 工具和提示词，同时保留任务与子代理。选择重启后仍有效；没有保存选择的历史任务板保持开启。

设置 `defaultEnabled: true` 可在首次模型步骤之前启用新根 Session，包括普通分叉。初始化将选择保存为 `team/mode`；保存失败会拒绝 Agent 创建。已有选择优先，恢复 Session 时始终不应用默认值，包括从未保存选择的会话。后代使用其存活根节点的模式。[SDK 配置指南](../../../docs/user/guide/python-sdk.zh.md#enable-team-mode)提供可直接使用的 patch；标准 bundle 保持此选项关闭。

模式切换无需等待排队中的任务修改即可生效。每项修改在开始时检查当前模式：已经进入执行的操作继续完成，仍在排队的操作若开始时 Team 仍关闭则被拒绝。重新开启允许后续操作继续。保存失败时，已经追加的选择仍然有效；重试同一选择会再次保存，不重复记录模式。

当 subagent 需要持久化共享任务归属和依赖关系时，添加此包。与 `@deepseek-ai/dsh-tool-agent-team` 一起挂载可提供模型工具。

### 何时选择

委派 agent 需要划分和跟踪共享工作时选择此包。无需共享任务板时，普通 subagent 已足够。Team 不创建隔离工作目录、不跨进程协调，也不自动释放任务所有者。

### 最小工作配置

<a id="smallest-working-setup"></a>

在已经提供 continuable subagent、其消息工具和持久会话存储的组合（例如基于 `@deepseek-ai/dsh-base` 的 profile）中挂载两个 Team 包：

```yaml
# smallest Team addition over a composition with continuable subagents
- name: '@deepseek-ai/dsh-agent-team'
- name: '@deepseek-ai/dsh-tool-agent-team'
```

例如，让模型启动子代理审查差异，并在任务板上跟踪工作。配置字段均为可选项，在启动时校验：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `maxTasks` | `256` | 任务板上最多的未删除任务数 |
| `defaultEnabled` | `false` | 为没有已有选择的新根会话保存 Team 模式开启状态 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-agent-team)是每个受支持字段及其 JSDoc 的穷尽式真源。设置 `maxMembers`、`maxMessageBytes` 或 `disposalTimeoutMs` 的配置行不会激活，dsh 会在启动警告中指出该键；[升级指南](../../../docs/upgrade-guide/v0.2.1-rc.2/agent-team-subagents/guide.zh.md)列出替代方式。

### Teammate

让 Lead 使用工作 `description` 启动子代理：`subagent` 从全新上下文开始，`subagent_fork` 继承已完成轮次。返回的名称（例如 `reviewer`）用于寻址队友；传入 `name` 可选择名称。名称在同一创建者的子级之间唯一，描述可以重复。

每个根 agent 及其后代组成一个 Team。任务可分配给根 agent 或 subagent 运行时发现的任意深度的可继续执行后代。历史名册记录仍可读取，但不授予分配权限。

### teammate 之间的消息

成员通过标准 `list_agents` 发现整棵树，并通过 `send_message` 按名称联系另一成员。subagent 运行时负责路由、发送方归属和冷恢复。

### 共享任务板

任何成员都可以创建任务并声明读写资源。创建者与执行者分别记录，来源任务用于组织拆分关系，只有资源声明无法表达的前置条件才需要显式依赖。

成员可认领任务开始工作、完成任务、释放任务或重新打开任务。根 agent 可将任务重新分配给自身或任意可达的可继续执行后代。其他成员自行认领任务。所有变更均采用比较并交换，过期更新无法覆盖较新的工作。

文件和目录使用工作区相对路径。多个任务可以同时读取，写入与范围重叠的读写互斥，目录覆盖其下的文件和目录。领取、派发及修改资源时，在同一笔 Lead 事务中检查完整声明。冲突时保留原授权和任务修订号。

团队模式在启动时提示智能体先申请新增路径，包括命令将访问的路径。Worker 主动修改声明遇到冲突时，可以挂起等待，保留任务并归还执行槽。重新获得执行槽后，运行时复核资源图和任务修订号。取消等待会撤回申请。出现 `resource_cycle` 时，Lead 可以释放挂起的任务并重新规划，原申请随之失效。

Lead 可以在启动或恢复调度时通过 `plan` 设置有序且互不重复的里程碑。任务的 `phase` 可以是完整条目或冒号前的唯一名称，拆分任务默认继承来源任务的阶段。阶段不限制并行。

Lead 通过 `team_schedule_wait` 等待阶段完成、决策请求或用户输入。Worker 在 `output` 保存结果。通过 `set_dependencies` 新增未完成的前置任务会让当前任务重新排队，提交前应先停止工作并保存交接说明。资源变更被拒时先联系持有者，协商失败后通过 `escalate` 说明仍未解决的问题。

Lead 发布独立任务后调用一次 `team_schedule_start`，用 `goal` 记录总目标和验收标准。总目标不占用执行槽。需要决策时，Lead 可通过 `team_schedule_status` 查看空闲容量、就绪任务、资源和依赖阻塞以及写入热点。事件会提示 Lead 关注已完成的里程碑、失败任务、依赖环和写入热点。负责人可以缩小写入范围，也可以并行准备变更后交给一个任务统一集成。调度器为读写范围建立索引，批量预留相互兼容的任务，保存分配结果后启动 Worker。调度器优先选择冲突较少的就绪任务，按子智能体树的容量补位。任意成员新增任务都会触发调度。`schedulerProvider` 默认使用 `spawn`，必须支持继续执行。通过 `agent-team.config.writeHotspotThreshold` 设置触发 Lead 热点通知的最少写任务数，默认 5，取值为不小于 2 的整数。看板统计待处理、派发中和执行中的任务声明或申请写入的重叠范围，按任务去重。等待前置依赖的任务也计入，已完成的任务立即排除。未达到阈值时写入仍互斥。`maxWriterBypasses` 默认值为 8，用于限制等待中的写任务被跳过的轮数。派发中和进行中的任务占用资源。子智能体退出时仍未完成的任务标记为失败，Lead 核对后可重新打开任务。

看板串行预留资源，允许多个互不冲突的任务同时启动子智能体。自动派工进入执行态后，Worker 会在运行时上下文收到初始授权和版本号。没有匹配的授权时，Worker 通过 `team_task_get` 确认任务并读取交接记录。Worker 一起读取已知输入，缺少信息时再查找文件或任务。每次派工都会提示 Worker 发现独立工作就立即发布，用 `parent_task_id` 标记来源，传递适用的用户约束并继续自己的工作。即使达到委派深度上限或所有执行槽都已占满，Worker 仍可发布任务。资源与执行槽可用后，调度器自动派工。

Host 的 `team/dependency-change` 日志记录资源编辑和依赖更新。每条记录包含会话、任务、操作人、版本、原声明、申请内容及结果。冲突记录包含占用方。保存未确认时，先重读任务再决定下一步。

`team_schedule_pause` 暂停新增派工，`team_schedule_resume` 恢复调度。会话恢复后先核对历史占用，再恢复调度。通过 `team_schedule_wait` 收到 `schedule_review` 后，Lead 验收输出，使用返回的版本号调用 `team_schedule_finish`。验收期间新增任务将使该版本失效。

### FIFO 事件与 Lead 策略

发布初步计划后，Lead 单独调用 `team_schedule_wait`。调度器会持续派发互相兼容的任务，普通进度更新不会唤醒 Lead。每个运行中的根会话有一条队列，只允许一个消费者等待。Lead 处理完队首事件及其 `strategy` 后再等待下一个。`event.sequence` 按入队顺序递增。重复出现的同一问题保留原位置，已经解决的问题撤回后序号可能不连续。用户输入和成员私信会以 `inputPending` 中断等待，保留队列中的事件。

工具结果记录已交付的事件和策略。Host 的 `team/lead-event` 日志记录入队时的根会话、序号和事件类型。手动任务板遇到协商升级或依赖环时，通过收件箱提示 Lead 使用同一工具取事件。暂停、禁用 Team 或卸载插件会清除当前队列，恢复调度时重新评估任务板。队列只在当前进程内有效。

宿主插件可以通过 `ctx.agentTeams.leadPolicies` 为每类事件分别注册一个触发规则和一个处理策略。触发规则检查里程碑、依赖环、写入竞争、失败任务或协商升级的事实。对 `resource_hold_review`，`delay` 返回 0 表示立即触发，返回正整数表示等待指定毫秒数，返回 `undefined` 表示等到任务板发生变化。预算设为 0 会关闭计时。若扩展触发规则抛错，宿主会记录警告并用内置规则重新判断本次观察。调度器负责 `schedule_blocked`、`schedule_review` 和 `schedule_paused` 三种状态转换。

九类事件都可以更换策略。事件出队时，`decide` 提供操作建议和可用工具，资源占用保持不变。策略抛错后事件保留在队首，可以重试。卸载注册会恢复默认实现。下面的插件单独调整 `docs` 的触发阈值，并建议由一个负责人集成热点资源的变更。

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-team'

export const inject = ['agentTeams']

export function apply(ctx: Context) {
  const policies = ctx.agentTeams.leadPolicies
  ctx.effect(() => policies.registerTrigger('write_hotspot', {
    matches: ({ resource, writers, threshold }) => writers.length >= (resource === 'path:docs' ? 8 : threshold),
  }))
  ctx.effect(() => policies.registerStrategy('write_hotspot', {
    decide: ({ resource }) => ({
      action: 'Check whether one owner can integrate changes to ' + resource + ' while others prepare independent patches.',
      tools: ['team_graph', 'team_graph_plan', 'send_message'],
    }),
  }))
}
```

<a id="resource-graph"></a>
### 资源图

任务只需声明要读的文件和要产出的文件。例如，汇总任务读取 `left.js` 和 `right.js`，即使 Lead 最先发布汇总任务，它也会等待两个文件的写入任务。启动调度前先发布已知的产出任务。后来的声明无法改变已经开始的读取顺序。

| 资源范围重叠的声明 | 执行顺序 |
|---|---|
| 两个读取 | 可以并行。 |
| 默认读取和计划写入 | 先写后读。产出任务失败时，消费任务继续等待处理。 |
| 标记 `"version":"current"` 的读取和待执行写入 | 先读后写。只约束顺序，不复制文件内容。 |
| 读取指定 `"producer":"task-1"` 的产物 | 生产任务释放授权后，读取它最后一次确认的产物。后续写者等待该读者。 |
| 读取指定 `"version":1` 的产物 | 等待版本 1，在其他写者覆盖前读取。零表示初始工作区。 |
| 两个待执行写入 | 先满足前置条件，独立写任务中优先选择与其他写入重叠较少的任务，再按任务板顺序执行。 |
| 新声明与已占用资源冲突 | 占用者保留权限，直到变更或释放。 |

`team/resource-write` 按顺序记录已确认的文件变更。写入、删除以及移动涉及的源和目标各自递增版本，同时递增每个具名上级目录的版本。调用部分失败时只记录已成功的变更。声明或完成任务本身不产生版本。`team_resource_get` 返回 `version`、`lastWriterTaskId`，第二次变更起还会返回 `previousWriterTaskId`。两个 ID 可以指向同一任务。即使任务已释放资源，`team_task_get` 仍列出该任务每项资源的最新 `products`。

每个读取声明最多指定一个选择器。同一任务持有写权限期间可能多次修改文件，调度器在写入任务释放资源后才调度声明了该输入的读取任务。产物缺失、被删除或被覆盖时，`versionIssues` 说明无法授权的原因。可以修改输入或安排重新生成。图保存版本元数据，工作区保存当前内容。

```mermaid
flowchart LR
    Lead -->|Plan or revise tasks| Board
    Worker -->|Add tasks or edit reads and writes| Board
    Board -->|Current declarations and grants| Graph
    Graph -->|Ready tasks| Scheduler
    Scheduler -->|Reserve and dispatch| Worker
    Graph -->|Cycles or hot resources| Lead
    Graph -->|Active grants and waiting tasks| Reviews
    Reviews -->|Wait budget reached| Lead
    Lead -->|Request safe handoff| Worker
    Scheduler -->|Milestones or failures| Lead
```

用 `team_task_update` 的 `edit` 替换有变化的列表，省略的列表保持原样，空列表清除该类访问。先停止使用要移除的文件。如需交接任务，安全停下后用 `yield` 一并提交新列表和交接说明 `output`，释放全部占用并重新排队。仅用 `release` 仍会保留计划中的输入和输出。

需要决策时用 `team_graph` 查看依赖。边从前置任务指向依赖它的任务。`unlocks` 表示只差这个前置条件的待执行任务数。相同的环标识表示这些任务需要调整，其他任务仍可继续。用 `team_graph_plan` 预演变更，比较就绪任务数和环成员。预演运行中的任务时，默认假设执行者已让出任务。在单项变更中指定 `keep_running: true` 可以预演执行者缩小现有占用后继续工作。只有 Lead 可以应用修改，且仅能改待执行任务。系统在首次写入前校验全部预期版本，调度器不会在变更之间派工。每个任务单独记入日志，保存未确认时请重读所有受影响任务。

离线分析时，从 `@deepseek-ai/dsh-agent-team` 导入 [`TaskResourceGraph`](src/graph/index.ts)，用规范化后的任务板快照构造 `new TaskResourceGraph({ tasks, waits, products }, writeHotspotThreshold)`。`inspect({})` 查看当前顺序，`preview(replacements)` 比较不同任务版本，无需启动 Session。图按文件和上级目录建立索引，同一范围的写任务串成一条链。大量不同的产出任务和消费任务仍可能产生密集的边，查询结果按页返回。在竞争情况和写任务等待轮数相同时，调度器优先派发能解除更多阻塞的就绪任务。

### 处理长时间占用的资源

调度运行期间，系统按运行中任务持有的资源分别计时。待执行任务和申请变更被拒的 Worker 只在剩余前置条件全部为运行中的资源占用时计入等待。同一任务等同一目录下的多个文件只计一次。依赖环另行通知。共享读取不产生等待。

最长连续等待达到 `agent-team.config.resourceReviewMinMs`（默认 60000），并且当前各任务等待时间之和达到 `resourceReviewBudgetMs`（默认 180000）时，调度器将 `resource_hold_review` 事件加入队列。两个配置值均为整数毫秒。预算设为 0 可关闭定时提醒。按默认值，一个任务等待 180 秒、两个任务同时等待 90 秒、三个及以上任务同时等待 60 秒会触发提醒。写入热点阈值独立生效。

每个调度器只设置一个计时器，到期后重新核对当前图。冲突消失即结束对应等待。对同一持有者的同一资源，持续等待期间只提醒一次。若仅有待执行任务在等待且所有执行槽已占满，调度器会等到有空位时再决定是否提醒。运行中的 Worker 申请变更受阻时，即使满载也可触发提醒。暂停时清空计时。`team_graph` 按查询范围内的累计等待给持有者排序。Host 日志 `team/resource-review` 记录任务、资源和阈值。

例如，Worker 已写完 `shared.js`，还要写 `tail.js`。Lead 可以预演只保留 `tail.js`，查看 `gainedReady`。若产出已稳定，就请持有者通过 `edit` 释放 `shared.js`。如果还要修改这个文件，就保留占用。

对运行中的 Worker，`retryableEdits` 列出最后一个阻塞条件将消失的任务 ID，`reblockedEdits` 列出会再次受阻的申请。挂起的调用会自动重试，选择立即返回冲突的调用需要再次执行 `edit`。每次重试都检查最新授权。

离线分析时，在任务板每次更新和返回的等待时间到期时调用 `ResourceHoldTracker.update(graph.index, now)`。时间参数使用单调递增的整数毫秒。`inspect` 只读取当前指标，不会将提醒标为已发送。

要在[离线小仓库测试](../../../apps/cli/tests/agent-team-headless.e2e.ts)中测量资源释放的影响，先构建工作区，设置 `DSH_EXAMPLE_MODE=lib` 和 `DSH_TEAM_HOLD_METRICS=1`，再运行 `pnpm exec vitest run --config vitest.e2e.config.ts apps/cli/tests/agent-team-headless.e2e.ts -t "reviews a long resource hold" --reporter=verbose --silent=false`。Lead 做决策时，脚本驱动的 Worker 继续处理文件。`TEAM_HOLD_METRICS` 从首个任务发布计时到最后一个任务完成，单位为毫秒。用 `activeMs` 的总和除以 `elapsedMs` 的总和得到平均并发。`blockedMs` 是两个读任务等待写权限释放的累计时长。

### 等待与中断

标准 `wait_agent` 工具等待当前调用者的下一步收件箱，无需 Team 模式即可使用；参见 [subagent 控制工具](../../subagent/tool-subagent-control/README.zh.md#wait_agent)。任务变化和 Team 模式切换不会结束等待、添加收件箱输入或启动空闲 Agent。需要 Agent 处理更新时使用 `send_message`。

当 [subagent 控制插件](../../subagent/tool-subagent-control/README.zh.md#use-this-package)启用 `config.interrupt` 时，祖先可通过 `interrupt_agent` 停止后代的当前轮次。内置配置默认关闭此工具。中断保留尚未认领的排队消息，也不改变任务归属。

### 成功与失败的表现

成功时返回已提交的任务修订。未知所有者、未就绪任务、过期修订、未授权修改和任务数量耗尽会报告类型化错误。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释服务背后的设计决策并指出实现它们的代码位置；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

本服务建立在四项承诺之上：

- **一棵树、一套身份。** subagent 运行时解析根并发现后代；Team 不维护第二套成员权限来源。
- **持久日志、派生状态。** Lead 日志拥有任务和子级目录事实；每个目标 Agent 拥有已接受的消息。
- **显式权限。** 每个服务方法都要求传入当前实际调用的 `Agent`。持有者或 Lead 可以编辑任务，只有 Lead 可以改派。Worker 运行时，只有它自己能变更读写声明或交出任务。暂停派工期间这条规则仍然有效。
- **超出上限时明确失败。** `maxTasks` 是经过校验的部署值，耗尽时报告类型化错误，而不是复用 id。

任务提交与 Agent 输入等待保持分离；[`wait_agent`](../../subagent/tool-subagent-control/README.zh.md#wait_agent) 仅等待调用者的收件箱。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口、配置校验和任务服务注册 |
| [`src/lead/`](src/lead/) | 事件触发规则、FIFO 交付和处理策略 |
| [`src/graph/holds.ts`](src/graph/holds.ts) | 资源等待指标与下一次提醒时间 |
| [`src/graph/products.ts`](src/graph/products.ts) | 版本分配、写入者查询与输入选择 |
| [`src/graph/dependencies.ts`](src/graph/dependencies.ts) | 执行顺序与冲突判断。调度器与等待中的 Worker 共用一份索引，任务、申请或产物变化后重新计算。 |
| [`src/task-updates.ts`](src/task-updates.ts) | 主动申请、挂起、重试与取消 |
| [`src/task-products.ts`](src/task-products.ts) | 将确认写入的产物归入当前任务 |
| [`src/workspace.ts`](src/workspace.ts) | 统一任务声明与产物的宿主路径 |
| [`src/task-transitions.ts`](src/task-transitions.ts) | 校验角色权限并推导任务变更，不产生副作用 |
| [`src/task-graph.ts`](src/task-graph.ts) | 校验显式依赖、产物来源和资源申请 |
| [`src/task-board.ts`](src/task-board.ts) | 任务修订号校验、分派、图调整与冲突上报 |
| [`src/journal.ts`](src/journal.ts) | 串行化的 Lead 日志事务与提交通知 |
| [`src/projection.ts`](src/projection.ts) | 回放保存的模式与任务记录，发布 `agentTeam` 客户端视图 |
| [`src/task-view.ts`](src/task-view.ts) | 任务板与客户端视图共用的纯任务就绪性和写入重叠推导 |

### Team 身份与成员关系

subagent 服务通过 `subagents.rootOf()` 解析当前在线调用者的根。中间创建者可以离线。普通 Session fork 会成为一棵新树的根。Team 使用该根 Session 作为任务板所有者，不另设成员对象。

### 任务受让者

重新分配通过与 `list_agents` 相同的发现机制解析根或可继续执行后代。历史 `team/member` 记录保留在 Session 日志中，不能授权分配。

### 消息与历史 mailbox

成员通信、Steer 投递、冷恢复和发送方包装属于 subagent 运行时。历史 `team/message/queued`、`team/message/delivered` 记录和 `team-message` 来源仍可解码，但绝不再投递或确认。

### 共享任务板

任务是完整的版本化快照。修改必须携带 `expectedRevision`；过期更新报告 `TEAM_TASK_STALE_REVISION`。数字形式的 `task-<n>` id 保持在安全整数范围内。删除的任务保留为重放墓碑，但不占用 `maxTasks`，也不出现在 `listTasks()` 中。读取历史任务时将 `writeScopes` 转为目录写入。任务视图统一返回 `reads` 和 `writes`，`resourceBlockedBy` 标明前置任务，`conflicts` 指明冲突资源和占用方。

### 持久性模型

Team 在激活前要求 `sessionPersistence` 可用。`Service.init` 等待 `agentTeam` 投影注册完成后才发布服务就绪状态。日志持有返回的 handle，通过 `stateOf(session)` 读取任务状态；调用者使用 Team 服务，不另行注册 reader。

任务修改在向当前在线根 Session 追加 `team/task` 前响应取消，随后等待刷盘完成。取消不能撤回已追加的记录。刷盘失败或没有监听器参与时，以 `TEAM_TASK_PERSISTENCE_UNCONFIRMED` 报告任务 id 和修订号：任务已可见，但持久性未知。重试前先读取该任务。任务记录仅保留在日志中。不重写已提交任务或历史载荷代次。

第 11 版投影检查点保存各任务每项资源的最新产物、待处理申请、任务修订、调度活动和恢复元数据。旧检查点从 Lead 的 Session 日志重建，忽略历史名册和邮箱记录。详见[兼容性记录](../../../docs/persistence-changes/2026-12-17-team-products.zh.md)。

### Dispose

卸载服务会注销投影。保留的 handle 仍可读取，并在已获准工作收尾期间按需折叠 Session 事件。Team 不拥有 Agent：队友仍由 subagent 运行时管理，容量、收尾和拆除均由后者负责。

### 浏览器投影

`agentTeam` 投影发布未删除任务视图，并在最后有效状态旁报告失败。历史名册与邮箱记录不会导致任务板投影失败。投影失败后，任务读取和修改均以 `TeamError` `TEAM_STATE_CORRUPT` 报错，不再追加任务事件。模式选择仍可保存并生效，包括关闭 Team；投影错误持续可见。无效模式载荷保留最后有效选择，并发布投影错误。[子系统参考](../../../docs/subsystems/agent-team.zh.md#web-projection)定义线上的类型。

[Web UI](../../client/ui-agent-team/README.zh.md)展示任务、资源和调度状态。普通 subagent 导航负责成员列表；任务所有者标签显示所有者的完整名称，所有者没有名称时显示其 Session id。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从共享子系统类型逐步进入工具表面、subagent 运行时与升级指南。

- [Agent Teams 子系统](../../../docs/subsystems/agent-team.zh.md)——持久 Team 类型与 `ctx.agentTeams` 服务 API。
- [tool-agent-team 包](../tool-agent-team/README.zh.md) — 任务工具和共享任务板策略。
- [Subagent 运行时](../../subagent/subagent/README.zh.md)——teammate 使用的可继续子级、消息、中断与生命周期。
- [升级指南](../../../docs/upgrade-guide/v0.2.1-rc.2/agent-team-subagents/guide.zh.md)——已移除的 Team 工具、服务方法与配置键的替代方式。

-----

<a id="model-experience"></a>
## 模型体验

### 任务视图与错误

#### 模型看到什么

模型通过任务工具结果读取任务视图。host 视图和持久任务记录以 `ownerId`（Session id）标识所有者，并在可选的 `ownerName` 中保留不可变的完整名称。认领与重新分配一起保存两个字段；释放、重新打开和取消分配一起清除两个字段。缺少 `ownerName` 的历史任务显示 `ownerId`；[任务工具](../tool-agent-team/README.zh.md)向模型展示所有者名称。过期更新报告当前修订。任务更新不会结束 `wait_agent`；需要成员处理更新时，发送明确消息。

#### Token 影响

每个任务结果增加一个紧凑任务视图。每次等待最多返回一个决策事件及其依据。普通进度更新不会增加收件箱文本。

#### KV Cache 影响

任务记录保持在模型历史之外。任务结果追加在可复用请求前缀之后。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明一支团队目前不能做什么、或哪些方面需要特别的运维关注。它们是当前包约束，不是与其他协作机制的对比。

- **全量视图广播** — 每次任务变更向已连接浏览器发送完整的未删除任务板。
- **单进程** — 成员可观察共享文件系统编辑；此包不提供 worktree、远程成员、合并或文件系统锁。
- **资源协作** — 资源图只对已声明的访问排序。文件和搜索工具执行前不会查询看板，漏报的访问仍可能发生冲突。[Team 工具插件](../tool-agent-team/README.zh.md) 在执行后报告本地写入。其他集成可以调用 `recordWrites` 报告已确认的变更。Shell 命令、生成器、外部编辑和远程主机不自动记录版本。
- **任务更新不会恢复成员** — 需要成员继续工作时发送明确消息。

- **通信限定在一棵树内**——成员不能向无关 Team 发消息；只有祖先能中断后代。
- **成员关系需要在线 Team 根**——中间创建者完成或释放后，成员保留 Team 身份；根缺失时不再属于活动 Team。
- **不会自动释放 owner**——成员不活动、interrupt、进程退出与工作失败都不会释放任务 owner。
- **历史排队消息保持未投递**——没有对应投递记录的 `team/message/queued` 记录仍可在 Lead 日志中读取，但不会有成员收到它们。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本开发备注是维护者的工作上下文，明确不具权威性。

#### 未来方向

尚未决定的方向包括自动释放归属和通过 worktree 隔离文件系统；两者均未承诺。

</details>
