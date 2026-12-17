# Agent Teams

English | [中文](agent-team.zh.md)

Types shared by the shared task board, model tools, and host adapters. The [package README](../../packages/team/agent-team/README.md) owns coordination semantics; this page records durable and client-visible forms from [`packages/team/agent-team/src/types.ts`](../../packages/team/agent-team/src/types.ts).

## Identity and historical roster

`TeamId` brands the root `SessionId`; `TeamTaskId` uses `task-<n>`. `TeamMessageId` and roster records remain for historical decoding. The subagent runtime resolves the tree and discovers eligible task owners at arbitrary depth; historical roster entries grant no authority.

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

Historical records retain their recorded `provisioning`, `active`, or `failed` phase. Current turn activity belongs to ordinary subagent discovery and Session status, independently of task completion.

## Messages and historical mailbox

Members exchange ordinary [subagent messages](subagent.md), retaining the real sender Session id. Task changes do not end inbox waits, add inbox messages, or start idle agents. Send an explicit message when an agent needs to act on a task update. The following historical mailbox types remain readable; Team never delivers their pending records.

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

Historical `team-message` sources retain the old message id and sender attribution; the client uses them for the message title and icon.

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

## Shared task DAG

Every task event stores a complete snapshot. `revision` is the compare-and-set value and increments by one per mutation. `blockedBy` edges must name non-deleted tasks and keep the graph acyclic. Historical `writeScopes` represent directory writes. New task records store normalized `reads` and `writes`.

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

Tasks in `dispatching` or `in_progress` hold resources. A `failed` task awaits review. Views include creator, source and conflicts.

Agents request new paths with an explicit task edit before using them, including through commands. File tools and searches do not consult the graph before execution. `team/resource-wait` keeps requested access separate from active grants. A `suspended` Worker retains ownership and lends its execution slot while waiting. After reacquiring capacity the runtime checks the task revision and graph again.

The [resource graph](../../packages/team/agent-team/README.md#resource-graph) derives `resourceBlockedBy` from pending declarations, active grants and denied edits. The service recomputes these constraints when the board changes. Explicit `blockedBy` covers prerequisites that cannot be expressed as file access.

`team/resource-write` records the producing task, confirmed file changes and new versions in the Lead log. Each change also advances its named parent directories. A read can select an output by `producer` or numeric `version`. `team_resource_get` gives `lastWriterTaskId` and, when available, `previousWriterTaskId`. `versionIssues` explains unavailable inputs.

Use `TeamGraphQuery` to focus a `TeamGraphView` on an overlapping resource or a task and its neighbors. The edge direction is prerequisite to dependent. `TeamGraphPlan` proposes replacement declarations for named revisions. `TeamGraphResult` compares the ready sets before and after. `TeamDiagnostics` counts explicit and resource blockers separately, assigning tasks with both to the explicit count.

A `TeamTaskGrant` contains the task id, first editable revision and granted reads and writes for one scheduled worker. The runtime context can supply this grant when the worker starts. An assignment with handoff notes requires a task read. A later edit invalidates the original grant snapshot.

`TeamScheduleWaitResult` contains the current schedule status and revision. A decision pairs the sequenced `TeamLeadEvent` with its `TeamLeadAction`. A direct inbox interruption sets `inputPending` and preserves the queue. The tool result records the delivery.

<a id="web-projection"></a>

## Web projection

`agentTeam.enabled` exposes the root Session’s saved selection. New Sessions default to false; `team/mode` records explicit selections. Historical tasks imply enabled until an explicit selection. Only the root can call `setEnabled`; descendants share that mode. The Web menu calls the same method through `remote.agentTeams.setEnabled`, with the root Session id resolved to its live Agent by the Gateway. Mode writes take effect before awaiting persistence. The Team tool provider updates the tree's tools from the logged selection; prompt providers read the selection when evaluated. Task mutations check the current mode when their queued operation starts; admitted mutations may finish. Mode changes do not end inbox waits. A failed flush leaves the appended selection active; retrying the same selection flushes it without a duplicate event.

The root Session publishes non-deleted task views through `SessionProjectionMap.agentTeam`. `failure` reports a rejected persisted task or mode record beside the last valid state. Historical roster and mailbox records are not projected. Views identify every owner by its Session id; the task panel and task tools display the owner's agent name, or the Session id when the owner has no name.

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

## Replay

The `agentTeam` projection replays task records selected by `TeamId` and the Session’s own mode selections. Subagent discovery owns current tree membership and ignores inherited catalog authority. Session event `seq` and `time` own ordering and timing. Committed durable generations are preserved. The [package README](../../packages/team/agent-team/README.md) defines task operations and limits.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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

/** Record confirmed file changes without requesting access or revising the task.
 * @param caller - member whose local tool made the changes.
 * @param changes - successful file mutations in commit order.
 * @returns completion after publishing writes attributable to an active assignment.
 */
async recordWrites(caller: Agent, changes: readonly TeamResourceMutation[]): Promise<void>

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

Types: [Agent](core.md)

Source: [`packages/team/agent-team/src/index.ts`](../../packages/team/agent-team/src/index.ts)
<!-- END GENERATED cordis-surface -->
