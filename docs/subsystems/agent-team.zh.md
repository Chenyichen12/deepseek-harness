# Agent Teams

[English](agent-team.md) | 中文

共享任务板、模型工具和 host 适配器共享的类型。[包 README](../../packages/team/agent-team/README.zh.md)负责协调语义；本页记录 [`packages/team/agent-team/src/types.ts`](../../packages/team/agent-team/src/types.ts) 中的持久化和客户端可见形式。

## 身份与历史名册

`TeamId` 品牌化根 `SessionId`；`TeamTaskId` 使用 `task-<n>`。`TeamMessageId` 和名册记录为历史解码保留。subagent 运行时解析树，并发现任意深度的有效任务所有者；历史名册条目不授予权限。

```ts type-equiv
/** Historical roster value written by earlier Team builds on every teammate lifecycle change. */
interface TeamMemberSnapshot {
  readonly id: SessionId
  readonly name: string
  readonly description: string
  readonly provider: string
  readonly context: 'fresh' | 'fork'
  readonly phase: TeamMemberPhase
  readonly error?: string
}
```

历史记录保留其记录的 `provisioning`、`active` 或 `failed` 阶段。当前轮次活动属于普通 subagent 发现和 Session 状态，与任务完成相互独立。

## 消息与历史 mailbox

成员交换普通 [subagent 消息](subagent.zh.md)，保留真实发送方 Session id。任务变更不会结束收件箱等待、添加收件箱消息或启动空闲 agent。需要 agent 处理任务更新时，发送明确消息。下列历史邮箱类型保持可读；Team 绝不投递其待处理记录。

```ts type-equiv
/** One peer message recorded by the historical Team mailbox. */
interface TeamMessageSnapshot {
  readonly id: TeamMessageId
  readonly senderId: SessionId
  readonly senderName: string
  readonly targetId: SessionId
  readonly content: ContentBlock[]
}
```

历史 `team-message` source 保留旧消息 id 与发送者归属；客户端用它们展示消息标题和图标。

```ts type-equiv
/** Source recorded by a target Session for one historical Team mailbox delivery. */
interface TeamMessageSource {
  readonly kind: 'team-message'
  readonly teamId: TeamId
  readonly messageId: TeamMessageId
  readonly senderId: SessionId
  readonly senderName: string
}
```

## 共享任务 DAG

每条 task event 都存储完整快照。`revision` 是 compare-and-set 值，每次变更递增 1。`blockedBy` edge 必须指向未删除任务，并维持无环图。历史 `writeScopes` 表示目录写入，新任务保存规范化的 `reads` 和 `writes`。

```ts type-equiv
/** Whole durable task snapshot; every mutation increments {@link revision}. */
interface TeamTaskSnapshot extends TaskDetails {
  readonly id: TeamTaskId
  readonly revision: number
  readonly subject: string
  readonly description: string
  readonly status: TeamTaskStatus
  readonly ownerId?: SessionId
  /** Immutable agent path captured at assignment; absent on unnamed historical owners. */
  readonly ownerName?: string
  readonly blockedBy: TeamTaskId[]
  readonly writeScopes: string[]
}
```

派发中（`dispatching`）及执行中（`in_progress`）的任务占用资源。`failed` 任务等待负责人处理。任务视图携带创建者、来源和冲突信息。

`team/resource-wait` 将申请与已授权范围分开记录。`suspended` 表示该 Worker 等待资源期间保留归属并归还执行槽。重新获得执行槽后，运行时再次检查任务修订号和资源图。

[资源图](../../packages/team/agent-team/README.zh.md#resource-graph)根据待执行任务的声明、生效的占用和被拒绝的变更推导 `resourceBlockedBy`。任务板发生变化后，服务重新计算约束。显式 `blockedBy` 用于无法通过文件读写表达的前置条件。

`team/resource-write` 在 Lead 的日志中记录生产任务、已确认变更的文件及其新版本。每次变更还递增具名上级目录的版本。读取可以用 `producer` 或数字 `version` 选择产物。`team_resource_get` 返回 `lastWriterTaskId` 和可用时的 `previousWriterTaskId`。无法提供指定版本时，`versionIssues` 说明原因。

使用 `TeamGraphQuery` 将 `TeamGraphView` 聚焦于重叠资源或任务及其相邻任务。边由前置任务指向依赖方。`TeamGraphPlan` 针对指定版本提出替换声明，`TeamGraphResult` 比较前后的就绪集合。`TeamDiagnostics` 分别统计显式阻塞和资源阻塞，同时受两者阻塞的任务计入显式阻塞。

`TeamTaskGrant` 包含自动派工的任务编号、首个可编辑版本以及授予该 Worker 的读写范围。Worker 开工时可以在运行时上下文获得这份授权。存在交接记录时需要读取任务。后续编辑会使初始授权快照失效。

`TeamScheduleWaitResult` 包含当前调度状态和版本号。每次决策同时返回带序号的 `TeamLeadEvent` 和对应的 `TeamLeadAction`。收件箱输入中断等待时设置 `inputPending`，保留队列。工具结果记录此次交付。

<a id="web-projection"></a>

## Web 投影

`agentTeam.enabled` 提供根 Session 保存的选择。新 Session 默认为 false；`team/mode` 记录显式选择。历史任务在显式选择前视为开启。仅根可调用 `setEnabled`；后代共享该模式。Web 菜单通过 `remote.agentTeams.setEnabled` 调用同一方法，Gateway 将根 Session id 解析为其存活 Agent。模式写入先立即生效，再等待刷盘。Team 工具提供方依据已记录的选择更新整棵树的工具；提示词提供方在求值时读取选择。任务修改在排队操作开始时检查当前模式；已获准的修改可继续完成。模式变更不会结束收件箱等待。刷盘失败时已追加的选择仍然生效；重试相同选择会再次刷盘，不重复追加事件。

根 Session 通过 `SessionProjectionMap.agentTeam` 发布未删除任务视图。`failure` 在最后有效状态旁报告被拒绝的持久化任务或模式记录。历史名册与邮箱记录不参与投影。视图以 Session id 标识每个负责人；任务面板和任务工具显示负责人的 agent 名称，负责人没有名称时显示其 Session id。

```ts type-equiv
/** Runtime-enriched task view returned to tools and hosts. */
interface TeamTaskView extends TaskDetails {
  /** Latest observed product per resource, even after the task drops its grant. */
  readonly products?: TeamResourceWrite[]
  readonly suspended?: true
  readonly requestedAccess?: { reads: TeamResourceRead[]; writes: TeamResource[] }
  readonly versionIssues?: TeamVersionIssue[]
  readonly conflicts?: TeamConflict[]
  /** Unfinished resource prerequisites, derived from the live declarations. */
  readonly resourceBlockedBy?: TeamTaskId[]
  readonly id: TeamTaskId
  readonly revision: number
  readonly subject: string
  readonly description: string
  readonly status: TeamTaskStatus
  readonly blockedBy: TeamTaskId[]
  readonly writeScopes: string[]
  readonly ownerId?: SessionId
  /** Immutable agent path captured at assignment; absent on unnamed historical owners. */
  readonly ownerName?: string
  readonly ready: boolean
  readonly writeScopeWarnings: string[]
}
```

```ts type-equiv
/**
 * Durable Team state published to browser clients through the Lead Session's
 * `agentTeam` projection. `failure` names the first rejected persisted Team
 * record; tasks then stay at the last valid state.
 */
interface TeamProjection {
  readonly diagnostics?: TeamDiagnostics
  readonly activity?: TeamActivity[]
  readonly enabled: boolean
  readonly tasks: TeamTaskView[]
  readonly resources?: TeamResourceView[]
  readonly schedule?: TeamSchedule
  readonly failure?: string
}
```

## 回放

`agentTeam` 投影按 `TeamId` 重放任务记录，并重放 Session 自身的模式选择。subagent 发现负责当前树成员关系，不将继承目录作为权限来源。Session 事件的 `seq` 和 `time` 负责排序和时间。已提交的持久化代次保持不变。[包 README](../../packages/team/agent-team/README.zh.md)定义任务操作和限制。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxagentteams--teamservice"></a>

### `ctx.agentTeams` — `TeamService`

Agent Teams service backed by the exact live Lead Session log.

```ts cordis-catalog
/**
 * Read the Team selection shared by the caller's subagent tree.
 * @param caller - exact live root or descendant.
 * @returns whether Team tools and guidance are enabled.
 */
isEnabled(caller: Agent): boolean

/**
 * Save a root Session's Team selection without stopping children or deleting tasks.
 * The selection takes effect before awaiting persistence. The Team tool provider updates the
 * tree's tools from the logged selection; prompt providers read the selection when evaluated. Task mutations
 * check the current mode when their queued operation starts; admitted operations finish.
 * @param agent - exact live root whose tree receives the selection.
 * @param enabled - selected Team mode.
 * @param signal - cancellation checked before changing the selection.
 * @returns fulfillment after the selection flushes.
 * @throws when called by a descendant or persistence fails. An appended selection remains active;
 * retrying the same selection flushes without a duplicate event.
 */
@Remote async setEnabled(agent: Agent, enabled: boolean, signal?: AbortSignal): Promise<void>

/**
 * Create one unowned pending task in the Team Lead log.
 * @param caller - exact live Team member creating the task.
 * @param request - task text, blockers and resource declarations.
 * @param signal - cancellation before the task event is appended; omitted means no cancellation.
 * @returns the revision-one task view.
 * @throws TEAM_TASK_PERSISTENCE_UNCONFIRMED when the task is visible but durability is unknown; read it before retrying.
 */
async createTask(caller: Agent, request: CreateTeamTaskRequest, signal?: AbortSignal): Promise<TeamTaskView>

/**
 * Return one task, including a deleted tombstone.
 * @param caller - exact live Team member reading the task.
 * @param id - Team-local task identity.
 * @returns the latest task value and derived readiness diagnostics.
 */
getTask(caller: Agent, id: TeamTaskId): TeamTaskView

/** Read the initial resource grant without accepting a pending dispatch.
 * @param caller - live Team member receiving the assignment.
 * @returns the caller's first active grant, absent for handoffs, later revisions or other members.
 */
initialGrant(caller: Agent): TeamTaskGrant | undefined

/** Acknowledge the caller's dispatch before returning its first editable revision.
 * @param caller - live member reading the task.
 * @param id - shared task id.
 * @returns the latest task view.
 */
async readAssignment(caller: Agent, id: TeamTaskId): Promise<TeamTaskView>

/**
 * List current non-deleted tasks in numeric creation order.
 * @param caller - exact live Team member reading the board.
 * @returns detached current task views.
 */
listTasks(caller: Agent): TeamTaskView[]

/**
 * Compare-and-set one authorized task transition.
 * @param caller - exact live Team member authorizing the mutation.
 * @param request - task identity, expected revision, action, and action fields.
 * @param signal - cancellation before the task event is appended; omitted means no cancellation.
 * @returns the committed next task revision.
 * @throws TEAM_TASK_BLOCKED if the Lead tries to change a running worker's grants or take its assignment away.
 * @throws TEAM_TASK_PERSISTENCE_UNCONFIRMED when the task is visible but durability is unknown; read it before retrying.
 */
async updateTask(caller: Agent, request: UpdateTeamTaskRequest, signal?: AbortSignal): Promise<TeamTaskView>

/** Acquire all paths of an operation before allowing it to run.
 * @param caller - exact live member performing the operation.
 * @param request - canonical workspace files and directories to access together.
 * @param signal - operation cancellation while waiting for access or execution capacity.
 * @returns a lease to finish even on failure, including for an unassigned Lead reading a free path.
 */
async beginAccess(caller: Agent, request: TeamAccessRequest, signal: AbortSignal): Promise<TeamAccessLease>

/** Inspect the live resource-derived order without reserving work.
 * @param caller - live member of the enabled Team.
 * @param query - optional task or resource focus and page, defaulting to the first board page.
 * @returns current bottlenecks, runnable counts and reasoned dependencies.
 */
graph(caller: Agent, query: TeamGraphQuery = {}): TeamGraphView

/** Preview a replacement or, as Lead, commit checked pending revisions before the next dispatch.
 * @param caller - live member, or the Lead when applying.
 * @param plan - proposed declarations. Omit apply to simulate without affecting grants.
 * @param signal - optional cancellation before the first append.
 * @returns the graph impact at the checked revisions.
 */
async planGraph(caller: Agent, plan: TeamGraphPlan, signal?: AbortSignal): Promise<TeamGraphResult>

/** Inspect declared resources and their holders.
 * @param caller - a live member.
 * @returns the shared board's resources.
 */
listResources(caller: Agent): TeamResourceView[]

/** Wait for a decision event or new Lead input without polling.
 * @param caller - live Team Lead.
 * @param signal - cancellation of the waiting tool call.
 * @returns the oldest outstanding decision or an interruption by direct input.
 */
async wait(caller: Agent, signal: AbortSignal): Promise<TeamScheduleWaitResult>

/** Inspect the scheduler or change admission as Lead.
 * @param caller - current Team member.
 * @param action - operation on this root.
 * @param revision - review revision for finish.
 * @param goal - objective and acceptance criteria for a new run.
 * @param plan - ordered milestones on start or resume. Omission on resume preserves the current plan.
 * @returns the current run and capacity.
 */
async schedule(caller: Agent, action: 'start' | 'resume' | 'pause' | 'finish' | 'status', revision?: number, goal?: string, plan?: string[]): Promise<TeamSchedule & TeamDiagnostics & { writeHotspotThreshold: number }>
```

Types: [Agent](core.zh.md)

Source: [`packages/team/agent-team/src/index.ts`](../../packages/team/agent-team/src/index.ts)
<!-- END GENERATED cordis-surface -->
