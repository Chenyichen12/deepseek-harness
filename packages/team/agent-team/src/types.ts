/** Public Agent Teams identities, durable records, and service request values. */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Identifies the implicit team rooted at one top-level Session. */
export type TeamId = Branded<'TeamId'>

/**
 * Brand one root Session identity as its implicit Team identity.
 * @param id - Root Session identity.
 * @returns the same string branded as a Team identity.
 */
export function TeamId(id: SessionId | string): TeamId {
  return id as TeamId
}

/** Stable identifier for one task in a Team. */
export type TeamTaskId = Branded<'TeamTaskId'>

/**
 * Brand a validated task id.
 * @param id - Team-local task identity.
 * @returns the same string branded as a Team task identity.
 */
export function TeamTaskId(id: string): TeamTaskId {
  return id as TeamTaskId
}

/** Stable identifier for one durable peer message. */
export type TeamMessageId = Branded<'TeamMessageId'>

/**
 * Brand a generated peer-message id.
 * @param id - Durable mailbox message identity.
 * @returns the same string branded as a Team message identity.
 */
export function TeamMessageId(id: string): TeamMessageId {
  return id as TeamMessageId
}

/**
 * Teammate lifecycle. Continuable children of the Lead are always `active`;
 * `provisioning` and `failed` appear only in historical roster records.
 */
export type TeamMemberPhase = 'provisioning' | 'active' | 'failed'

/** Historical roster value written by earlier Team builds on every teammate lifecycle change. */
export interface TeamMemberSnapshot {
  readonly id: SessionId
  readonly name: string
  readonly description: string
  readonly provider: string
  readonly context: 'fresh' | 'fork'
  readonly phase: TeamMemberPhase
  readonly error?: string
}

/** Durable task lifecycle. */
export type TeamTaskStatus = 'pending' | 'dispatching' | 'failed' | 'in_progress' | 'completed' | 'deleted'

/** Resource payloads keyed by the kind used in the Team log. */
export interface TeamResourceKindMap {
  path: { path: string; type: 'file' | 'directory' }
}

/** A resource declaration is independent of its access mode. */
export type TeamResource = {
  [K in keyof TeamResourceKindMap]: { kind: K } & TeamResourceKindMap[K]
}[keyof TeamResourceKindMap]

/** Choose one producer or an exact workspace version. Omit both for the last planned output. */
export type TeamResourceRead = TeamResource & { version?: 'current' | number; producer?: TeamTaskId }

/** A committed write advances this resource independently of the owning task's revision. */
export interface TeamResourceWrite {
  resource: TeamResource
  version: number
  /** Deletion advances the version but leaves no readable output. */
  deleted?: true
}

/** A tool's complete access set, checked together before it can touch files. */
export interface TeamAccessRequest {
  reads: readonly TeamResourceRead[]
  writes: readonly TeamResource[]
  /** For discovery tools, read the current tree and release any extra reads when the call ends. */
  scan?: boolean
}

/** Admission for one tool call. Settle with the actual mutations, even after partial failure. */
export interface TeamAccessLease {
  /** When access changed, contains the latest grant after settlement. */
  readonly grant?: TeamTaskGrant
  /** Record successful mutations in commit order and end the operation.
   * @param writes - confirmed publications, empty for a read or rejected write.
   * @returns completion after the Lead log is flushed.
   */
  finish(writes: readonly Omit<TeamResourceWrite, 'version'>[]): Promise<void>
}

/** Most recent write of one task to a particular resource. */
export interface TeamProduct extends TeamResourceWrite {
  taskId: TeamTaskId
  previousWriterTaskId?: TeamTaskId
}

/** A requested product that the live workspace cannot supply. */
export interface TeamVersionIssue {
  resource: TeamResourceId
  version: number
  lastWriterTaskId?: TeamTaskId
  reason: 'superseded' | 'missing' | 'deleted'
}

/** Stable Team resource identity. */
export type TeamResourceId = Branded<'TeamResourceId'>

/** Current holders and pending requests for a resource. */
export interface TeamResourceView {
  id: TeamResourceId
  resource: TeamResource
  /** Zero before the first successful write observed on this board. */
  version: number
  lastWriterTaskId?: TeamTaskId
  previousWriterTaskId?: TeamTaskId
  deleted?: true
  readers: TeamTaskId[]
  writers: TeamTaskId[]
  waitingReaders: TeamTaskId[]
  waitingWriters: TeamTaskId[]
}

/** A conflicting holder and the requested resource. */
export interface TeamConflict {
  resource: TeamResourceId
  taskId: TeamTaskId
  owner: string
  access: 'read' | 'write'
}

/** Granted access and its task revision at assignment or after a resource change. */
export interface TeamTaskGrant {
  taskId: TeamTaskId
  revision: number
  reads: TeamResourceRead[]
  writes: TeamResource[]
}

/** Resource request that failed without changing the task revision. */
export interface TeamResourceWait {
  /** The access operation is waiting for a grant in the current worker. */
  suspended?: true
  taskId: TeamTaskId
  revision: number
  reads: TeamResourceRead[]
  writes: TeamResource[]
}

/** Focus one live graph query on a task or overlapping resource. */
export interface TeamGraphQuery {
  taskId?: TeamTaskId
  resource?: TeamResource
  cursor?: number
  limit?: number
}

/** Outstanding ordering constraint. The prerequisite runs before the dependent. */
export interface TeamGraphEdge {
  from: TeamTaskId
  to: TeamTaskId
  reason: 'produce' | 'current' | 'serialize' | 'hold' | 'request' | 'explicit'
  resource?: TeamResourceId
  fromAccess?: 'read' | 'write'
  toAccess?: 'read' | 'write'
}

/** Counts for the whole board, independent of selection and pagination. */
export interface TeamGraphSummary {
  pending: number
  running: number
  ready: number
  resourceBlocked: number
  dependencyBlocked: number
  cycles: number
  hotspots: number
}

/** Continuous contention on one granted resource since the last scheduler start or resume. */
export interface TeamGraphHold {
  resource: TeamResourceId
  heldMs: number
  oldestWaitMs: number
  /** Sum of the current waiters' elapsed times, counting each task once. */
  waiterMs: number
  waiting: number
  /** The scheduler has queued a review for this episode of contention. */
  reviewed: boolean
}

/** A task's immediate impact and cycle membership, ranked for planning. */
export interface TeamGraphNode {
  id: TeamTaskId
  revision: number
  status: TeamTaskStatus
  owner?: string
  ready: boolean
  blockers: number
  dependents: number
  unlocks: number
  cycle?: TeamTaskId
  access?: 'read' | 'current' | 'write'
  request?: 'read' | 'current' | 'write'
  suspended?: true
  versionIssues?: TeamVersionIssue[]
  /** Most pressing current resource hold in this query, while automatic review is enabled. */
  hold?: TeamGraphHold
}

/** Task and edge pages use the same cursor. Cycle labels identify a member of the component. */
export interface TeamGraphView {
  summary: TeamGraphSummary
  tasks: TeamGraphNode[]
  edges: TeamGraphEdge[]
  nextCursor?: number
}

/** Replace selected task declarations together, keeping omitted fields. */
export interface TeamGraphChange {
  taskId: TeamTaskId
  expectedRevision: number
  reads?: readonly TeamResourceRead[]
  writes?: readonly TeamResource[]
  description?: string
  /** Preview the active owner continuing with a subset of its current grants. */
  keepRunning?: boolean
}

/** Read-only simulation unless the Lead explicitly requests a pending-task rewrite. */
export interface TeamGraphPlan {
  changes: readonly TeamGraphChange[]
  apply?: boolean
}

/** Predicted graph changes, or the committed changes when applied. */
export interface TeamGraphResult {
  applied: boolean
  before: TeamGraphSummary
  after: TeamGraphSummary
  gainedReady: TeamTaskId[]
  lostReady: TeamTaskId[]
  /** Running tasks whose outstanding edits would lose their last blocker. Each must still retry. */
  retryableEdits: TeamTaskId[]
  /** Running tasks whose previously unblocked edits would face a blocker again. */
  reblockedEdits: TeamTaskId[]
  cyclicTasks: TeamTaskId[]
}

/** Last reported state of the Lead's scheduling run. */
export interface TeamSchedule {
  /** Minimum distinct writers for hotspot reporting, absent on older schedules. */
  writeHotspotThreshold?: number
  /** Lead's objective and acceptance criteria, independent of executable tasks. */
  goal?: string
  /** Ordered milestones. Resource grants and unfinished prerequisites determine dispatch order. */
  plan?: string[]
  status: 'running' | 'paused' | 'blocked' | 'review' | 'finished'
  running: number
  limit: number
  revision: number
  reason?: string
}

/** Evidence for one Lead decision. Task and resource identities are local to this Team. */
export type TeamLeadSignal =
  | { kind: 'milestone_completed'; milestone: string }
  | { kind: 'resource_cycle'; taskIds: TeamTaskId[] }
  | { kind: 'write_hotspot'; resource: TeamResourceId; writers: TeamTaskId[] }
  | { kind: 'task_failed'; taskId: TeamTaskId }
  | { kind: 'worker_escalation'; taskId: TeamTaskId; reason: string; conflicts: TeamConflict[] }
  | {
    kind: 'resource_hold_review'
    taskId: TeamTaskId
    hold: TeamGraphHold
    availableSlots: number
    unlocks: number
    minMs: number
    budgetMs: number
  }
  | { kind: 'schedule_blocked'; reason: string }
  | { kind: 'schedule_review' }
  | { kind: 'schedule_paused'; reason?: string }

/** Ordered within one live root. Withdrawn events can leave gaps in the sequence. */
export type TeamLeadEvent = TeamLeadSignal & { sequence: number }

/** A strategy recommends operations. The Lead still acts through authorized tools. */
export interface TeamLeadAction {
  action: string
  tools: string[]
}

/** One decision at a time. External input leaves the Team queue intact. */
export type TeamScheduleWaitResult = { status: TeamSchedule['status']; revision: number } & (
  | { inputPending: false; event: TeamLeadEvent; strategy: TeamLeadAction }
  | { inputPending: true; event?: never; strategy?: never }
)

/** Live board diagnostics shared by the Lead and the client. */
export interface TeamDiagnostics {
  available: number
  ready: number
  resourceBlocked: number
  dependencyBlocked: number
  hotspots: { resource: TeamResourceId; writers: TeamTaskId[] }[]
}

/** Ordered schedule transitions and changed resource requests in this run. */
export type TeamActivity =
  | { seq: number; status: TeamSchedule['status'] }
  | { seq: number; taskId: TeamTaskId; waiting: boolean; reads: TeamResourceId[]; writes: TeamResourceId[] }

/** Fields absent from historical task records. */
interface TaskDetails {
  /** Latest worker result or handoff notes. */
  readonly output?: string
  readonly phase?: string
  readonly createdBy?: SessionId
  readonly creatorName?: string
  readonly parentTaskId?: TeamTaskId
  readonly reads?: TeamResourceRead[]
  readonly writes?: TeamResource[]
}

/** Whole durable task snapshot; every mutation increments {@link revision}. */
export interface TeamTaskSnapshot extends TaskDetails {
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

/** Runtime-enriched task view returned to tools and hosts. */
export interface TeamTaskView extends TaskDetails {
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

/**
 * Durable Team state published to browser clients through the Lead Session's
 * `agentTeam` projection. `failure` names the first rejected persisted Team
 * record; tasks then stay at the last valid state.
 */
export interface TeamProjection {
  readonly diagnostics?: TeamDiagnostics
  readonly activity?: TeamActivity[]
  readonly enabled: boolean
  readonly tasks: TeamTaskView[]
  readonly resources?: TeamResourceView[]
  readonly schedule?: TeamSchedule
  readonly failure?: string
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Saved selection and non-deleted task board of the Team rooted at the projected Session. */
    agentTeam: TeamProjection
  }
}

/** One peer message recorded by the historical Team mailbox. */
export interface TeamMessageSnapshot {
  readonly id: TeamMessageId
  readonly senderId: SessionId
  readonly senderName: string
  readonly targetId: SessionId
  readonly content: ContentBlock[]
}

/** Source recorded by a target Session for one historical Team mailbox delivery. */
export interface TeamMessageSource {
  readonly kind: 'team-message'
  readonly teamId: TeamId
  readonly messageId: TeamMessageId
  readonly senderId: SessionId
  readonly senderName: string
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'team-message': TeamMessageSource
    /** Runtime status delivered to the Lead or a blocked owner. */
    'team-notice': { kind: 'team-notice'; teamId: TeamId }
  }
}

/** Team-service defaults and deployment limits. */
export interface Config {
  /** Enable new roots without a saved selection before their first step; defaults to false. Resumes retain saved mode. */
  readonly defaultEnabled?: boolean
  /** Maximum non-deleted tasks retained by one Team. */
  readonly maxTasks?: number
  /** Continuable provider used for automatic Team dispatch. */
  readonly schedulerProvider?: string
  /** Maximum number of dispatch rounds a ready writer can be bypassed. */
  readonly maxWriterBypasses?: number
  /** Minimum distinct writers for a resource hotspot. Defaults to 5, minimum 2. */
  readonly writeHotspotThreshold?: number
  /** Minimum continuous wait in milliseconds before a resource review. */
  readonly resourceReviewMinMs?: number
  /** Cumulative milliseconds of the current waiting tasks required for review. Zero disables timed reviews. */
  readonly resourceReviewBudgetMs?: number
}

/** Input for creating one shared task. */
export interface CreateTeamTaskRequest {
  readonly phase?: string
  readonly parentTaskId?: TeamTaskId
  readonly subject: string
  readonly description: string
  readonly blockedBy?: readonly TeamTaskId[]
  readonly reads?: readonly TeamResourceRead[]
  readonly writes?: readonly TeamResource[]
  readonly writeScopes?: readonly string[]
}

/** Supported task mutation actions. */
export type TeamTaskAction =
  | 'claim'
  | 'release'
  | 'yield'
  | 'edit'
  | 'set_dependencies'
  | 'escalate'
  | 'complete'
  | 'reopen'
  | 'reassign'
  | 'delete'

/** Compare-and-set mutation of one shared task. */
export interface UpdateTeamTaskRequest {
  /** Suspend a worker on an unsuccessful grant expansion. Omit for a nonblocking host edit. */
  readonly waitForResources?: boolean
  readonly output?: string
  readonly phase?: string
  readonly taskId: TeamTaskId
  readonly expectedRevision: number
  readonly action: TeamTaskAction
  readonly subject?: string
  readonly description?: string
  readonly blockedBy?: readonly TeamTaskId[]
  readonly reads?: readonly TeamResourceRead[]
  readonly writes?: readonly TeamResource[]
  readonly writeScopes?: readonly string[]
  readonly owner?: SessionId
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** User-selected Team mode; child Agents use the selection of their runtime root. */
    'team/mode': { enabled: boolean }
    /** Historical teammate lifecycle value; new teammates are continuable entries in the Lead's subagent catalog. */
    'team/member': { version: 2; teamId: TeamId; member: TeamMemberSnapshot }
    /** Pending access changes retain the previous grant. Suspended workers retry automatically. */
    'team/resource-wait': { teamId: TeamId; request: TeamResourceWait }
    /** Ordered, successful file mutations in a single tool call on the owning board. */
    'team/resource-write': { teamId: TeamId; taskId: TeamTaskId; writes: TeamResourceWrite[] }
    /** Last scheduler report for the owning root. */
    'team/schedule': { teamId: TeamId; schedule: TeamSchedule }
    /** Whole shared-task value, stored only in the Team Lead Session. */
    'team/task': { version: 2 | 3; teamId: TeamId; task: TeamTaskSnapshot }
    /** Historical mailbox enqueue; new sends use the target Agent inbox. */
    'team/message/queued': { version: 2; teamId: TeamId; message: TeamMessageSnapshot }
    /** Historical acknowledgement that the target Session recorded a queued message. */
    'team/message/delivered': {
      version: 2
      teamId: TeamId
      messageId: TeamMessageId
      targetId: SessionId
    }
  }
}
