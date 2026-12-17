/** Shared Team task DAG commands and runtime-enriched views. */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type { DependencyIndex } from './graph/dependencies.ts'
import { TaskResourceGraph } from './graph/index.ts'
import type { ResourceHoldTracker } from './graph/holds.ts'
import { retainsOnlyGrantedAccess } from './graph/narrow.ts'
import { assertProducers } from './graph/products.ts'
import { TeamError } from './error.ts'
import type { TeamJournal } from './journal.ts'
import type { WorkerSignal } from './lead/decisions.ts'
import type { TeamState } from './projection.ts'
import { assertTaskGraphCandidate, grantConflicts } from './task-graph.ts'
import { pendingTask, proposeTransition } from './task-transitions.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { TeamTaskId } from './types.ts'
import type {
  CreateTeamTaskRequest,
  TeamGraphQuery,
  TeamGraphView,
  TeamGraphPlan,
  TeamGraphResult,
  TeamConflict,
  TeamTaskSnapshot,
  TeamTaskView,
  UpdateTeamTaskRequest,
} from './types.ts'
import { projectTaskView } from './task-view.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { access, holds } from './resources.ts'
import { requiredText } from './validation.ts'
import { declarationsForWorkspace, workspaceResource } from './workspace.ts'

/** Owns Team task limits, authorization, transitions, and derived views. */
export class TeamTaskBoard {
  private readonly waitCycles = new WeakMap<Agent, Set<string>>()

  /**
   * @param ctx - subagent discovery for task assignees.
   * @param journal - authoritative Lead-log transaction owner.
   * @param maxTasks - maximum non-deleted tasks retained by one Team.
   * @param publish - route confirmed escalation and cycle evidence to this root's decisions.
   */
  constructor(
    private readonly ctx: Context,
    private readonly journal: TeamJournal,
    private readonly maxTasks: number,
    private readonly publish: (root: Agent, signal: WorkerSignal) => void,
  ) {}

  private state(root: Agent) {
    const state = this.journal.state(root)
    if (state.enabled !== true) throw new TeamError('enable Agent Teams for this Session before using the task board', 'TEAM_DISABLED')
    return state
  }

  /**
   * Create one unowned pending task in the Team Lead log.
   * @param caller - exact live Agent creating the task.
   * @param root - live subagent tree root owning the board.
   * @param request - task text, blockers and resource declarations.
   * @param signal - cancellation before append; omitted means no cancellation.
   * @returns the revision-one task view.
   */
  async create(caller: Agent, root: Agent, request: CreateTeamTaskRequest, signal?: AbortSignal): Promise<TeamTaskView> {
    return this.journal.transact(root.id, async () => {
      signal?.throwIfAborted()
      const state = this.state(root)
      const active = state.tasks.filter(task => task.status !== 'deleted').length
      if (active >= this.maxTasks) {
        throw new TeamError(`Team task limit ${this.maxTasks} reached`, 'TEAM_TASK_LIMIT')
      }
      const id = brandString<TeamTaskId>(`task-${state.nextTaskNumber}`)
      if (state.tasks.some(task => task.id === id)) {
        throw new TeamError('Team task id space exhausted', 'TEAM_TASK_LIMIT')
      }
      const parent = request.parentTaskId === undefined ? undefined : state.tasks.find(task => task.id === request.parentTaskId)
      if (request.parentTaskId !== undefined && (!parent || parent.status === 'deleted')) {
        throw new TeamError(`parent task "${request.parentTaskId}" not found`, 'TEAM_TASK_NOT_FOUND')
      }
      const phase = request.phase ?? parent?.phase
      const task: TeamTaskSnapshot = {
        id,
        ...(phase !== undefined && { phase: requiredText(phase, 'phase', 200) }),
        createdBy: caller.id,
        creatorName: this.ctx.subagents.namesOf(caller).self,
        ...(request.parentTaskId && { parentTaskId: request.parentTaskId }),
        ...declarationsForWorkspace(request),
        revision: 1,
        subject: requiredText(request.subject, 'subject', 200),
        description: requiredText(request.description, 'description', 16_384),
        status: 'pending',
        blockedBy: [...(request.blockedBy ?? [])],
      }
      assertTaskGraphCandidate(state.tasks, task)
      // The transaction queue may outlive its caller.
      this.ctx.subagents.rootOf(caller)
      await this.journal.appendAndFlush(root, task)
      return this.committedView(root, task)
    })
  }

  /**
   * Return one task, including a deleted tombstone.
   * @param root - live subagent tree root owning the board.
   * @param id - Team-local task identity.
   * @returns the latest task value and derived readiness diagnostics.
   */
  get(root: Agent, id: TeamTaskId): TeamTaskView {
    const state = this.state(root)
    const task = state.tasks.find(candidate => candidate.id === id)
    if (task === undefined) throw new TeamError(`team task "${id}" not found`, 'TEAM_TASK_NOT_FOUND')
    return projectTaskView(state, task, this.journal.dependencies.get(state))
  }

  /**
   * List current non-deleted tasks in numeric creation order.
   * @param root - live subagent tree root owning the board.
   * @returns detached current task views.
   */
  list(root: Agent): TeamTaskView[] {
    const state = this.state(root)
    const graph = this.journal.dependencies.get(state)
    return state.tasks
      .filter(task => task.status !== 'deleted')
      .map(task => projectTaskView(state, task, graph))
  }

  /** Inspect the same ordering constraints used for admission.
   * @param root - owner of the board.
   * @param query - optional focus and page.
   * @param threshold - configured hotspot threshold.
   * @param reviews - live wait measurements from the current scheduler, if running.
   * @returns a detached graph page.
   */
  graph(root: Agent, query: TeamGraphQuery, threshold: number, reviews?: ResourceHoldTracker): TeamGraphView {
    const graph = new TaskResourceGraph(this.state(root), threshold)
    const resource = query.resource && workspaceResource(query.resource)
    const pressure = reviews?.inspect(graph.index, Math.floor(performance.now()), resource)
    return graph.inspect(resource ? { ...query, resource } : query, pressure)
  }

  /** Validate all replacements before publishing any of them under the dispatch lock.
   * @param caller - live teammate, or the Lead for writes.
   * @param root - exact tree root.
   * @param plan - proposed changes, previewed unless explicitly applied.
   * @param threshold - configured hotspot threshold.
   * @param signal - optional cancellation before publication.
   * @returns the readiness change predicted at this revision.
   */
  async plan(caller: Agent, root: Agent, plan: TeamGraphPlan, threshold: number, signal?: AbortSignal): Promise<TeamGraphResult> {
    return this.journal.transact(root.id, async () => {
      signal?.throwIfAborted()
      this.ctx.subagents.rootOf(caller)
      const state = this.state(root)
      if (plan.apply && caller !== root) throw new TeamError('Only the Lead can apply graph changes', 'TEAM_LEAD_REQUIRED')
      if (!plan.changes.length) throw new TeamError('Provide at least one graph change', 'TEAM_INVALID_ARGUMENT')
      const graph = new TaskResourceGraph(state, threshold)
      const changes = new Map<TeamTaskId, TeamTaskSnapshot>()
      for (const change of plan.changes) {
        const id = change.taskId
        if (changes.has(id) || (change.reads === undefined && change.writes === undefined && change.description === undefined)) {
          throw new TeamError('Supply one replacement per task with reads, writes or description', 'TEAM_INVALID_ARGUMENT')
        }
        const task = graph.index.task(id)
        if (task.revision !== change.expectedRevision) throw new TeamError('Read the latest revision of ' + id, 'TEAM_TASK_STALE_REVISION')
        if (change.keepRunning && (plan.apply || task.status !== 'in_progress')) {
          throw new TeamError('Only preview retained grants for a running task. Ask the owner to edit access.', 'TEAM_TASK_BLOCKED')
        }
        if (task.status !== 'pending' && (plan.apply || task.status !== 'in_progress')) {
          throw new TeamError('Only pending tasks can be rewritten. Ask active owners to yield safely.', 'TEAM_TASK_BLOCKED')
        }
        const grant = declarationsForWorkspace(change, task)
        if (change.keepRunning && !retainsOnlyGrantedAccess(task, grant)) {
          throw new TeamError('Narrow existing scopes and keep access modes and read versions unchanged.', 'TEAM_INVALID_ARGUMENT')
        }
        const next = {
          ...task, ...grant, revision: task.revision + 1,
          ...(change.description !== undefined && { description: requiredText(change.description, 'description', 16_384) }),
        }
        changes.set(id, change.keepRunning ? next : pendingTask(next))
      }
      for (const change of changes.values()) assertProducers(state.tasks, change.id, change.reads ?? [])
      const result = graph.preview(changes)
      if (!plan.apply) return result
      if (result.cyclicTasks.some(id => changes.has(id))) {
        throw new TeamError('Resolve the resource cycle before applying changes to ' + result.cyclicTasks.join(', '), 'TEAM_TASK_DEPENDENCY_CYCLE')
      }
      await this.journal.appendAndFlush(root, [...changes.values()])
      for (const [id, task] of changes) {
        this.ctx.logger.info('team/dependency-change ' + JSON.stringify({
          teamId: state.id, taskId: id, actorId: caller.id, action: 'plan', outcome: 'applied',
          revision: task.revision, before: access(graph.index.task(id)), requested: access(task),
        }))
      }
      return { ...result, applied: true }
    })
  }

  /**
   * Compare-and-set one authorized task transition.
   * @param caller - exact live Team member authorizing the mutation.
   * @param root - live subagent tree root owning the board.
   * @param request - task identity, expected revision, action, and action fields.
   * @param signal - cancellation before append; omitted means no cancellation.
   * @returns the updated task, the unchanged task on escalation or a suspended edit for retry.
   */
  async update(
    caller: Agent,
    root: Agent,
    request: UpdateTeamTaskRequest,
    signal?: AbortSignal,
  ): Promise<TeamTaskView | 'suspended'> {
    return this.journal.transact(root.id, async () => {
      signal?.throwIfAborted()
      const state = this.state(root)
      const current = state.tasks.find(task => task.id === request.taskId)
      if (current === undefined) throw new TeamError(`team task "${request.taskId}" not found`, 'TEAM_TASK_NOT_FOUND')
      if (current.revision !== request.expectedRevision) {
        throw new TeamError(
          `stale team task "${current.id}" revision ${request.expectedRevision}; current revision is ${current.revision}`,
          'TEAM_TASK_STALE_REVISION',
        )
      }
      if (current.status === 'deleted') throw new TeamError(`team task "${current.id}" is deleted`, 'TEAM_TASK_DELETED')
      if (current.status === 'dispatching' && !(caller === root && request.action === 'release' && current.ownerId &&
        state.schedule?.status === 'paused' && !this.ctx.agents.get(current.ownerId))) {
        throw new TeamError('Wait for dispatch to settle before changing this task', 'TEAM_TASK_BLOCKED')
      }
      const lead = caller === root
      const owner = current.ownerId === caller.id
      const suspended = state.waits?.some(wait => wait.taskId === current.id && wait.suspended)
      const handoff = lead && !owner && suspended && request.action === 'release'
      if (suspended && !handoff && !(owner && request.waitForResources)) {
        throw new TeamError('Wait for the pending edit or have the Lead release the suspended assignment.', 'TEAM_TASK_BLOCKED')
      }
      const actor = this.ctx.subagents.namesOf(caller).self
      const next = proposeTransition(state.tasks, current, request, { id: caller.id, name: actor, lead })
      if ('escalation' in next) {
        this.ctx.subagents.rootOf(caller)
        return this.escalate(root, state, current, next.escalation)
      }
      const task: TeamTaskSnapshot = {
        ...next,
        ...(request.action === 'reassign' && request.owner !== undefined && await this.resolveAssignee(root, request.owner, signal)),
        ...(request.output !== undefined && { output: requiredText(request.output, 'output', 16_384) }),
        revision: current.revision + 1,
      }
      const editsAccess = request.action === 'edit' &&
        (request.reads !== undefined || request.writes !== undefined)
      // Pausing dispatch does not stop a worker or its in-flight writes.
      if (lead && !owner && !handoff && current.status === 'in_progress' && current.ownerId &&
        (editsAccess || task.status !== current.status || task.ownerId !== current.ownerId) &&
        this.ctx.agents.get(current.ownerId)?.status === 'running') {
        throw new TeamError('Ask the running owner to finish, edit access or yield before changing the assignment.', 'TEAM_TASK_BLOCKED')
      }
      assertTaskGraphCandidate(state.tasks, task)
      const dependencyChange = request.action === 'yield' || request.action === 'set_dependencies' || editsAccess
      const logChange = (outcome: 'applied' | 'conflict' | 'unconfirmed', blockers: TeamConflict[] = []) => {
        if (!dependencyChange) return
        this.ctx.logger.info('team/dependency-change ' + JSON.stringify({
          teamId: state.id, taskId: task.id, actorId: caller.id, actor,
          action: request.action, outcome, previousRevision: current.revision,
          ...(outcome === 'applied' && { revision: task.revision }),
          before: { ...access(current), blockedBy: current.blockedBy },
          requested: { ...access(task), blockedBy: task.blockedBy },
          ...(blockers.length && { conflicts: blockers }),
        }))
      }
      if (holds(task) && (request.action === 'claim' || request.action === 'reassign' || editsAccess)) {
        const graph = this.journal.dependencies.get(state)
        const blocked = grantConflicts(graph, current, task)
        if (blocked.length && editsAccess) {
          signal?.throwIfAborted()
          this.ctx.subagents.rootOf(caller)
          logChange('conflict', blocked)
          const wait = { taskId: current.id, revision: current.revision, ...access(task),
            ...(request.waitForResources && { suspended: true as const }) }
          root.session.append('team/resource-wait', { teamId: state.id, request: wait })
          await this.journal.flushResources(root)
          const latest = this.journal.state(root)
          const changed = this.journal.dependencies.get(latest)
          this.notifyWaitCycles(root, latest, changed)
          if (request.waitForResources) return 'suspended'
        }
        if (blocked.length) {
          const planned = blocked.some(b => !holds(graph.task(b.taskId)))
          const next = planned
            ? 'Stop safely and yield with the updated declarations and output so the prerequisite can run.'
            : 'Coordinate via send_message. Retry after release or escalate with a description if negotiation fails.'
          throw new TeamError(JSON.stringify({ conflicts: blocked, next }), 'TEAM_RESOURCE_CONFLICT')
        }
      }
      signal?.throwIfAborted()
      // Queueing and assignee discovery may outlive the caller.
      this.ctx.subagents.rootOf(caller)
      try {
        await this.journal.appendAndFlush(root, task)
      } catch (error: unknown) {
        logChange('unconfirmed')
        throw error
      }
      logChange('applied')
      return this.committedView(root, task)
    })
  }

  private escalate(root: Agent, state: TeamState, current: TeamTaskSnapshot, reason: string): TeamTaskView {
    const wait = state.waits?.find(w => w.taskId === current.id && w.revision === current.revision)
    const graph = this.journal.dependencies.get(state)
    const conflicts = wait && graph.conflicts(current, { ...current, ...wait })
    if (!wait || !conflicts?.length) {
      throw new TeamError('No unresolved resource wait. Retry the requested edit if needed.', 'TEAM_TASK_INVALID_TRANSITION')
    }
    this.publish(root, { kind: 'worker_escalation', taskId: current.id, conflicts, reason, wait })
    return projectTaskView(state, current, graph)
  }

  private committedView(root: Agent, task: TeamTaskSnapshot): TeamTaskView {
    const state = this.journal.state(root)
    const graph = this.journal.dependencies.get(state)
    this.notifyWaitCycles(root, state, graph)
    return projectTaskView(state, task, graph)
  }

  /** A pending task's edit can close a loop with an earlier denied worker request. */
  private notifyWaitCycles(root: Agent, state: TeamState, graph: DependencyIndex) {
    if (!state.waits?.length) {
      this.waitCycles.delete(root)
      return
    }
    const previous = this.waitCycles.get(root)
    const current = new Set<string>()
    for (const members of graph.cycles()) {
      const cycle = members.map(id => graph.task(id))
      if (!cycle.some(holds)) continue
      const key = JSON.stringify(members)
      current.add(key)
      if (previous?.has(key)) continue
      const text = 'Resource wait cycle among ' + members.join(', ') +
        '. Inspect team_graph and coordinate with send_message. Stop safely before yielding with revised declarations.'
      this.publish(root, { kind: 'resource_cycle', taskIds: members })
      for (const id of new Set(cycle.flatMap(t => t.ownerId ? [t.ownerId] : []))) {
        if (id === root.id) continue
        this.ctx.agents.get(id)?.steer(createUserMessage({
          source: { kind: 'team-notice', teamId: state.id }, content: [{ type: 'text', text }],
        }))
      }
    }
    this.waitCycles.set(root, current)
  }

  /** Resolve a task owner through the same durable tree used by Agent discovery. */
  private async resolveAssignee(root: Agent, target: SessionId, signal?: AbortSignal): Promise<{ ownerId: SessionId; ownerName?: string }> {
    if (target === root.id) return { ownerId: target, ownerName: this.ctx.subagents.namesOf(root).self }
    const descendants = await this.ctx.subagents.listDescendants(root.id, signal)
    const member = descendants.find(entry => entry.kind !== 'diagnostic' && entry.mode === 'continuable' && entry.id === target)
    if (member !== undefined) return { ownerId: target, ...member.path === undefined ? {} : { ownerName: member.path } }
    throw new TeamError(`agent "${target}" is not a continuable descendant of this task board's root`, 'TEAM_MEMBER_NOT_FOUND')
  }
}
