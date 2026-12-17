/** Shared task boards owned by subagent tree roots. */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-subagent'
import { TeamError } from './error.ts'
import { TeamJournal } from './journal.ts'
import { teamProjectionDefinition, type TeamProjectionState } from './projection.ts'
import { DEFAULT_WRITE_HOTSPOT_THRESHOLD } from './diagnostics.ts'
import { TeamScheduler } from './scheduler.ts'
import { TeamLeadPolicies, type TeamLeadPolicyRegistry } from './lead/policies.ts'
import type { ResourceReviewPolicy } from './graph/holds.ts'
import { DependencyIndex } from './graph/dependencies.ts'
import { resources } from './resources.ts'
import { TeamTaskBoard } from './task-board.ts'
import { TeamAccess } from './access.ts'
import type { TeamTaskId } from './types.ts'
import type {
  Config,
  CreateTeamTaskRequest,
  TeamAccessLease,
  TeamAccessRequest,
  TeamTaskGrant,
  TeamTaskView,
  TeamDiagnostics,
  TeamGraphQuery,
  TeamGraphView,
  TeamGraphPlan,
  TeamGraphResult,
  TeamSchedule,
  TeamScheduleWaitResult,
  TeamResourceView,
  UpdateTeamTaskRequest,
} from './types.ts'

export type * from './types.ts'
export type { TeamResourceDefinition } from './resources.ts'
export { TeamId, TeamMessageId, TeamTaskId } from './types.ts'
export { TeamError } from './error.ts'
export type { TeamLeadPolicyRegistry } from './lead/policies.ts'
export type { TeamLeadStrategy, TeamLeadStrategies } from './lead/strategies.ts'
export type { TeamLeadTriggers, TeamLeadTrigger, TeamLeadTriggerFacts } from './lead/triggers.ts'
export { TaskResourceGraph } from './graph/index.ts'
export { ResourceHoldTracker, type ResourceReviewPolicy, type TeamHoldTrigger } from './graph/holds.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentTeams: TeamService
  }
}

const DEFAULT_MAX_TASKS = 256
const DEFAULT_REVIEW_MIN_MS = 60_000
const DEFAULT_REVIEW_BUDGET_MS = 180_000

/** Configuration keys removed when Team reused subagent creation and messaging. */
const REMOVED_CONFIG_KEYS = ['maxMembers', 'maxMessageBytes', 'disposalTimeoutMs'] as const

/** Validate one positive safe-integer deployment limit. */
function positiveLimit(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TeamError(`${name} must be a positive safe integer`, 'TEAM_INVALID_CONFIG')
  }
  return value
}

/** Agent Teams service backed by the exact live Lead Session log. */
export class TeamService extends TypertRemoteService {
  static inject = ['agents', 'sessions', 'sessionPersistence', 'sessionProjections', 'subagents']

  static Config: z<Config> = z.object({
    schedulerProvider: z.string().default('spawn'),
    writeHotspotThreshold: z.number().step(1).min(2).default(DEFAULT_WRITE_HOTSPOT_THRESHOLD),
    resourceReviewMinMs: z.number().step(1).min(1).default(DEFAULT_REVIEW_MIN_MS),
    resourceReviewBudgetMs: z.number().step(1).min(0).default(DEFAULT_REVIEW_BUDGET_MS),
    maxWriterBypasses: z.number().step(1).min(1).default(8),
    maxTasks: z.number().step(1).min(1).default(DEFAULT_MAX_TASKS),
    defaultEnabled: z.boolean().default(false),
  })

  private projection!: ProjectionHandle<TeamProjectionState>
  private readonly schedulers = new Map<Agent, TeamScheduler>()
  private readonly policies = new TeamLeadPolicies(() => {
    for (const scheduler of this.schedulers.values()) scheduler.wake()
  }, (kind, error) => {
    this.ctx.logger.warn('Team trigger failed for ' + kind + '. Using the built-in rule: ' + String(error))
  })
  /** Host extensions can change triggers and Lead decisions independently. */
  readonly leadPolicies: TeamLeadPolicyRegistry = this.policies
  private readonly provider: string
  private readonly writeHotspotThreshold: number
  private readonly reviewPolicy: ResourceReviewPolicy
  private readonly bypasses: number
  private readonly maxTasks: number
  private readonly defaultEnabled: boolean
  private journal!: TeamJournal
  private tasks!: TeamTaskBoard
  private access!: TeamAccess

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'agentTeams')
    for (const key of REMOVED_CONFIG_KEYS) {
      if (Object.hasOwn(config, key)) {
        throw new TeamError(
          `agent-team: ${key} is no longer supported; teammates are subagents, so subagent limits and inbox delivery apply`,
          'TEAM_INVALID_CONFIG',
        )
      }
    }
    this.provider = config.schedulerProvider ?? 'spawn'
    this.writeHotspotThreshold = config.writeHotspotThreshold ?? DEFAULT_WRITE_HOTSPOT_THRESHOLD
    if (!Number.isSafeInteger(this.writeHotspotThreshold) || this.writeHotspotThreshold < 2) {
      throw new TeamError('writeHotspotThreshold must be an integer of at least 2', 'TEAM_INVALID_CONFIG')
    }
    this.reviewPolicy = {
      minMs: positiveLimit('resourceReviewMinMs', config.resourceReviewMinMs ?? DEFAULT_REVIEW_MIN_MS),
      budgetMs: config.resourceReviewBudgetMs === 0 ? 0
        : positiveLimit('resourceReviewBudgetMs', config.resourceReviewBudgetMs ?? DEFAULT_REVIEW_BUDGET_MS),
    }
    this.bypasses = positiveLimit('maxWriterBypasses', config.maxWriterBypasses ?? 8)
    this.maxTasks = positiveLimit('maxTasks', config.maxTasks ?? DEFAULT_MAX_TASKS)
    this.defaultEnabled = config.defaultEnabled ?? false
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    this.projection = await ctx.sessionProjections.register(teamProjectionDefinition)
    this.journal = new TeamJournal(ctx, this.projection)
    this.tasks = new TeamTaskBoard(ctx, this.journal, this.maxTasks, (root, signal) => {
      if (this.isEnabled(root)) this.schedulerFor(root).worker(signal)
    })
    this.access = new TeamAccess(ctx, this.journal, this.tasks, root => this.schedulers.get(root)?.wake())
    ctx.on('subagent/end', ({ id }) => {
      for (const scheduler of this.schedulers.values()) {
        void scheduler.settled(id).catch((error: unknown) => { ctx.logger.warn('Team settlement failed: ' + String(error)) })
      }
    }, { global: true })
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end' || event.data.reason.kind !== 'aborted') return
      for (const [root, scheduler] of this.schedulers) {
        if (root.session === session && this.isEnabled(root)) {
          void scheduler.control('pause').catch((error: unknown) => { ctx.logger.warn('Team pause failed: ' + String(error)) })
        }
      }
    }, { global: true })
    ctx.on('agent/disposed', ({ agent }) => {
      this.schedulers.get(agent)?.dispose()
      this.schedulers.delete(agent)
    }, { global: true })
    ctx.effect(() => () => {
      this.access.dispose()
      for (const scheduler of this.schedulers.values()) scheduler.dispose()
      this.schedulers.clear()
    })
    ctx.on('agent/created', async ({ agent, source }) => {
      if (source === 'startup' || agent.session.header.origin === 'subagent') return
      const state = this.projection.stateOf(agent.session)
      if (state.enabled && state.schedule && !['paused', 'finished'].includes(state.schedule.status)) {
        await this.schedule(agent, 'pause')
      }
    })
    if (this.defaultEnabled) {
      ctx.on('agent/created', async ({ agent, source, signal }) => {
        // Child activation ownership is registered after agent/created settles.
        if (source !== 'startup' || agent.session.header.origin === 'subagent') return
        if (this.projection.stateOf(agent.session).enabled !== undefined) return
        await this.setEnabled(agent, true, signal)
      })
    }
  }

  /**
   * Read the Team selection shared by the caller's subagent tree.
   * @param caller - exact live root or descendant.
   * @returns whether Team tools and guidance are enabled.
   */
  isEnabled(caller: Agent): boolean {
    const root = this.ctx.subagents.rootOf(caller)
    return this.projection.stateOf(root.session).enabled === true
  }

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
  @Remote
  async setEnabled(agent: Agent, enabled: boolean, signal?: AbortSignal): Promise<void> {
    const root = this.ctx.subagents.rootOf(agent)
    if (root !== agent) throw new TeamError('change Team mode from the root Session', 'TEAM_LEAD_REQUIRED')
    signal?.throwIfAborted()
    if (!enabled) this.schedulers.get(root)?.pause()
    if (this.isEnabled(root) !== enabled) {
      root.session.append('team/mode', { enabled })
      this.journal.notify(root)
    }
    await this.ctx.sessions.flush(root.session)
  }

  /**
   * Create one unowned pending task in the Team Lead log.
   * @param caller - exact live Team member creating the task.
   * @param request - task text, blockers and resource declarations.
   * @param signal - cancellation before the task event is appended; omitted means no cancellation.
   * @returns the revision-one task view.
   * @throws TEAM_TASK_PERSISTENCE_UNCONFIRMED when the task is visible but durability is unknown; read it before retrying.
   */
  async createTask(caller: Agent, request: CreateTeamTaskRequest, signal?: AbortSignal): Promise<TeamTaskView> {
    const root = this.ctx.subagents.rootOf(caller)
    const task = await this.tasks.create(caller, root, request, signal)
    this.schedulers.get(root)?.wake()
    return task
  }

  /**
   * Return one task, including a deleted tombstone.
   * @param caller - exact live Team member reading the task.
   * @param id - Team-local task identity.
   * @returns the latest task value and derived readiness diagnostics.
   */
  getTask(caller: Agent, id: TeamTaskId): TeamTaskView {
    return this.tasks.get(this.ctx.subagents.rootOf(caller), id)
  }

  /** Read the initial resource grant without accepting a pending dispatch.
   * @param caller - live Team member receiving the assignment.
   * @returns the caller's first active grant, absent for handoffs, later revisions or other members.
   */
  initialGrant(caller: Agent): TeamTaskGrant | undefined {
    const root = this.ctx.subagents.rootOf(caller)
    return this.schedulers.get(root)?.initialGrant(caller.id)
  }

  /** Acknowledge the caller's dispatch before returning its first editable revision.
   * @param caller - live member reading the task.
   * @param id - shared task id.
   * @returns the latest task view.
   */
  async readAssignment(caller: Agent, id: TeamTaskId): Promise<TeamTaskView> {
    const root = this.ctx.subagents.rootOf(caller)
    await this.schedulers.get(root)?.accept(caller, id)
    return this.getTask(caller, id)
  }

  /**
   * List current non-deleted tasks in numeric creation order.
   * @param caller - exact live Team member reading the board.
   * @returns detached current task views.
   */
  listTasks(caller: Agent): TeamTaskView[] {
    return this.tasks.list(this.ctx.subagents.rootOf(caller))
  }

  /**
   * Compare-and-set one authorized task transition.
   * @param caller - exact live Team member authorizing the mutation.
   * @param request - task identity, expected revision, action, and action fields.
   * @param signal - cancellation before the task event is appended; omitted means no cancellation.
   * @returns the committed next task revision.
   * @throws TEAM_TASK_BLOCKED if the Lead tries to change a running worker's grants or take its assignment away.
   * @throws TEAM_TASK_PERSISTENCE_UNCONFIRMED when the task is visible but durability is unknown; read it before retrying.
   */
  async updateTask(caller: Agent, request: UpdateTeamTaskRequest, signal?: AbortSignal): Promise<TeamTaskView> {
    const root = this.ctx.subagents.rootOf(caller)
    if (request.waitForResources) return this.access.edit(caller, root, request, signal)
    try {
      return await this.tasks.update(caller, root, request, signal)
    } finally {
      // Denied edits can also commit a resource wait.
      this.schedulers.get(root)?.wake()
    }
  }

  /** Acquire all paths of an operation before allowing it to run.
   * @param caller - exact live member performing the operation.
   * @param request - canonical workspace files and directories to access together.
   * @param signal - operation cancellation while waiting for access or execution capacity.
   * @returns a lease to finish even on failure, including for an unassigned Lead reading a free path.
   */
  async beginAccess(caller: Agent, request: TeamAccessRequest, signal: AbortSignal): Promise<TeamAccessLease> {
    const root = this.ctx.subagents.rootOf(caller)
    const assignment = this.journal.state(root).tasks.find(t => t.ownerId === caller.id && t.status === 'dispatching')
    if (assignment) await this.schedulers.get(root)?.accept(caller, assignment.id)
    return this.access.begin(caller, root, request, signal)
  }

  /** Inspect the live resource-derived order without reserving work.
   * @param caller - live member of the enabled Team.
   * @param query - optional task or resource focus and page, defaulting to the first board page.
   * @returns current bottlenecks, runnable counts and reasoned dependencies.
   */
  graph(caller: Agent, query: TeamGraphQuery = {}): TeamGraphView {
    const root = this.ctx.subagents.rootOf(caller)
    return this.tasks.graph(root, query, this.writeHotspotThreshold, this.schedulers.get(root)?.reviews)
  }

  /** Preview a replacement or, as Lead, commit checked pending revisions before the next dispatch.
   * @param caller - live member, or the Lead when applying.
   * @param plan - proposed declarations. Omit apply to simulate without affecting grants.
   * @param signal - optional cancellation before the first append.
   * @returns the graph impact at the checked revisions.
   */
  async planGraph(caller: Agent, plan: TeamGraphPlan, signal?: AbortSignal): Promise<TeamGraphResult> {
    const root = this.ctx.subagents.rootOf(caller)
    const result = await this.tasks.plan(caller, root, plan, this.writeHotspotThreshold, signal)
    if (result.applied) this.schedulers.get(root)?.wake()
    return result
  }

  /** Inspect declared resources and their holders.
   * @param caller - a live member.
   * @returns the shared board's resources.
   */
  listResources(caller: Agent): TeamResourceView[] {
    if (!this.isEnabled(caller)) throw new TeamError('Enable Agent Teams first', 'TEAM_DISABLED')
    const state = this.journal.state(this.ctx.subagents.rootOf(caller))
    return resources(new DependencyIndex(state.tasks, state.waits, state.products), state.waits)
  }

  /** Wait for a decision event or new Lead input without polling.
   * @param caller - live Team Lead.
   * @param signal - cancellation of the waiting tool call.
   * @returns the oldest outstanding decision or an interruption by direct input.
   */
  async wait(caller: Agent, signal: AbortSignal): Promise<TeamScheduleWaitResult> {
    if (!this.isEnabled(caller)) throw new TeamError('Enable Agent Teams first', 'TEAM_DISABLED')
    if (this.ctx.subagents.rootOf(caller) !== caller) throw new TeamError('Only the Lead can wait for decisions', 'TEAM_LEAD_REQUIRED')
    const scheduler = this.schedulers.get(caller)
    if (!scheduler) throw new TeamError('Start dispatch before waiting', 'TEAM_TASK_BLOCKED')
    return scheduler.wait(signal)
  }

  /** Inspect the scheduler or change admission as Lead.
   * @param caller - current Team member.
   * @param action - operation on this root.
   * @param revision - review revision for finish.
   * @param goal - objective and acceptance criteria for a new run.
   * @param plan - ordered milestones on start or resume. Omission on resume preserves the current plan.
   * @returns the current run and capacity.
   */
  async schedule(caller: Agent, action: 'start' | 'resume' | 'pause' | 'finish' | 'status',
    revision?: number, goal?: string, plan?: string[]): Promise<TeamSchedule & TeamDiagnostics & { writeHotspotThreshold: number }> {
    const root = this.ctx.subagents.rootOf(caller)
    if (!this.isEnabled(root)) throw new TeamError('Enable Agent Teams first', 'TEAM_DISABLED')
    if (action !== 'status' && caller !== root) throw new TeamError('Only the Lead controls scheduling', 'TEAM_LEAD_REQUIRED')
    const scheduler = this.schedulerFor(root)
    return action === 'status' ? scheduler.status() : scheduler.control(action, revision, goal, plan)
  }

  private schedulerFor(root: Agent) {
    let scheduler = this.schedulers.get(root)
    if (!scheduler) {
      scheduler = new TeamScheduler(this.ctx, root, this.journal, this.provider, this.bypasses,
        this.writeHotspotThreshold, this.reviewPolicy, this.policies)
      this.schedulers.set(root, scheduler)
    }
    return scheduler
  }
}

export default TeamService
