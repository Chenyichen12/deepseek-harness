/** Shared Team task DAG commands and runtime-enriched views. */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import { TeamError } from './error.ts'
import type { TeamJournal } from './journal.ts'
import type { TeamState } from './projection.ts'
import { assertTaskGraphCandidate, TeamTaskGraphError } from './task-graph.ts'
import type { TeamTaskGraphViolation } from './task-graph.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { TeamTaskId } from './types.ts'
import type {
  CreateTeamTaskRequest,
  TeamTaskSnapshot,
  TeamTaskView,
  UpdateTeamTaskRequest,
} from './types.ts'
import { projectTaskView, taskReady } from './task-view.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { access, conflicts, holds, waitCycle } from './resources.ts'
import { requiredText } from './validation.ts'

function declarationsForWorkspace(input: Parameters<typeof access>[0]) {
  const result = access(input)
  if (process.platform !== 'win32') return result
  for (const value of [...result.reads, ...result.writes]) value.path = value.path.toLowerCase()
  return access(result)
}

const TASK_GRAPH_ERROR_CODES: Record<TeamTaskGraphViolation, string> = {
  missing: 'TEAM_TASK_NOT_FOUND',
  duplicate: 'TEAM_INVALID_ARGUMENT',
  cycle: 'TEAM_TASK_DEPENDENCY_CYCLE',
}

/** Owns Team task limits, authorization, transitions, and derived views. */
export class TeamTaskBoard {
  private readonly reported = new WeakMap<TeamTaskSnapshot, string>()

  /**
   * @param ctx - subagent discovery for task assignees.
   * @param journal - authoritative Lead-log transaction owner.
   * @param maxTasks - maximum non-deleted tasks retained by one Team.
   */
  constructor(
    private readonly ctx: Context,
    private readonly journal: TeamJournal,
    private readonly maxTasks: number,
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
      if (request.parentTaskId !== undefined) this.dependencies([request.parentTaskId], state)
      const phase = request.phase ?? state.tasks.find(t => t.id === request.parentTaskId)?.phase
      const declarations = declarationsForWorkspace(request)
      const task: TeamTaskSnapshot = {
        id,
        ...(phase !== undefined && { phase: requiredText(phase, 'phase', 200) }),
        createdBy: caller.id,
        creatorName: this.ctx.subagents.namesOf(caller).self,
        ...(request.parentTaskId && { parentTaskId: request.parentTaskId }),
        ...declarations,
        revision: 1,
        subject: requiredText(request.subject, 'subject', 200),
        description: requiredText(request.description, 'description', 16_384),
        status: 'pending',
        blockedBy: this.dependencies(request.blockedBy ?? [], state),
        writeScopes: declarations.writes.map(r => r.path),
      }
      this.assertTaskGraph(state, task)
      // The transaction queue may outlive its caller.
      this.ctx.subagents.rootOf(caller)
      await this.journal.appendAndFlush(root, task)
      return projectTaskView(state, task)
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
    return projectTaskView(state, task)
  }

  /**
   * List current non-deleted tasks in numeric creation order.
   * @param root - live subagent tree root owning the board.
   * @returns detached current task views.
   */
  list(root: Agent): TeamTaskView[] {
    const state = this.state(root)
    return state.tasks
      .filter(task => task.status !== 'deleted')
      .map(task => projectTaskView(state, task))
  }

  /**
   * Compare-and-set one authorized task transition.
   * @param caller - exact live Team member authorizing the mutation.
   * @param root - live subagent tree root owning the board.
   * @param request - task identity, expected revision, action, and action fields.
   * @param signal - cancellation before append; omitted means no cancellation.
   * @returns the committed next task revision, or the unchanged wait on escalation.
   */
  async update(
    caller: Agent,
    root: Agent,
    request: UpdateTeamTaskRequest,
    signal?: AbortSignal,
  ): Promise<TeamTaskView> {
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
      const authorizeOwner = (): void => {
        if (!lead && !owner) throw new TeamError('task mutation requires its owner or Team Lead', 'TEAM_TASK_UNAUTHORIZED')
      }
      if (request.output !== undefined && !['edit', 'complete', 'set_dependencies'].includes(request.action)) {
        throw new TeamError('output requires edit, complete or set_dependencies', 'TEAM_INVALID_ARGUMENT')
      }
      let next: TeamTaskSnapshot
      switch (request.action) {
        case 'claim': {
          if (current.ownerId !== undefined && current.ownerId !== caller.id) {
            throw new TeamError(`team task "${current.id}" is owned by another member`, 'TEAM_TASK_ALREADY_CLAIMED')
          }
          if (current.status !== 'pending') {
            throw new TeamError(`team task "${current.id}" is ${current.status}; claim requires pending`, 'TEAM_TASK_BLOCKED')
          }
          if (!taskReady(state, current)) {
            throw new TeamError(`team task "${current.id}" has unfinished dependencies; complete them before claiming`, 'TEAM_TASK_BLOCKED')
          }
          const name = this.ctx.subagents.namesOf(caller).self
          next = { ...this.withoutOwner(current), status: 'in_progress', ownerId: caller.id,
            ...name === caller.id ? {} : { ownerName: name } }
          break
        }
        case 'release':
          authorizeOwner()
          if (!holds(current)) throw new TeamError('only an in-progress task can be released', 'TEAM_TASK_INVALID_TRANSITION')
          next = this.withoutOwner({ ...current, status: 'pending' })
          break
        case 'edit': {
          authorizeOwner()
          if (request.output === undefined && request.phase === undefined &&
            request.subject === undefined && request.description === undefined &&
            request.writeScopes === undefined && request.reads === undefined && request.writes === undefined) {
            throw new TeamError('task edit requires changed text, phase, output or resources', 'TEAM_INVALID_ARGUMENT')
          }
          const declarations = declarationsForWorkspace({
            reads: request.reads ?? current.reads ?? [],
            writes: request.writes ?? (request.writeScopes ? access(request).writes : access(current).writes),
          })
          next = {
            ...current,
            ...(request.phase !== undefined && { phase: requiredText(request.phase, 'phase', 200) }),
            ...request.subject === undefined ? {} : { subject: requiredText(request.subject, 'subject', 200) },
            ...request.description === undefined
              ? {}
              : { description: requiredText(request.description, 'description', 16_384) },
            ...declarations,
            writeScopes: declarations.writes.map(r => r.path),
          }
          break
        }
        case 'set_dependencies':
          authorizeOwner()
          if (request.blockedBy === undefined) throw new TeamError('set_dependencies requires blocked_by', 'TEAM_INVALID_ARGUMENT')
          next = { ...current, blockedBy: this.dependencies(request.blockedBy, state, current.id) }
          if (holds(current) && !taskReady(state, next)) {
            if (!owner) throw new TeamError('Ask the worker to stop and yield with set_dependencies', 'TEAM_TASK_BLOCKED')
            next = this.withoutOwner({ ...next, status: 'pending' })
          }
          break
        case 'escalate': {
          if (!owner || lead) throw new TeamError('Only the assigned worker can escalate a resource wait', 'TEAM_TASK_UNAUTHORIZED')
          const reason = requiredText(request.description ?? '', 'description', 16_384)
          const wait = state.waits?.find(w => w.taskId === current.id && w.revision === current.revision)
          const blockers = wait ? conflicts({ ...current, ...wait }, state.tasks.filter(holds)) : []
          if (!blockers.length) {
            throw new TeamError('No unresolved resource wait. Retry the requested edit if needed.', 'TEAM_TASK_INVALID_TRANSITION')
          }
          const key = JSON.stringify(blockers)
          if (this.reported.get(current) !== key) {
            this.ctx.subagents.rootOf(caller)
            root.steer(createUserMessage({
              source: { kind: 'team-notice', teamId: state.id },
              content: [{ type: 'text', text: 'Resource negotiation failed for ' + current.id +
                '. Coordinate the waiting tasks. Blockers: ' + key + '. Worker report: ' + reason }],
            }))
            this.reported.set(current, key)
            this.ctx.logger.info('team/escalation ' + JSON.stringify({ teamId: state.id, taskId: current.id, blockers }))
          }
          return projectTaskView(state, current)
        }
        case 'complete':
          authorizeOwner()
          if (current.status !== 'in_progress') throw new TeamError('only an in-progress task can complete', 'TEAM_TASK_INVALID_TRANSITION')
          if (!taskReady(state, current)) throw new TeamError('Resolve unfinished dependencies before completion', 'TEAM_TASK_BLOCKED')
          next = { ...current, status: 'completed' }
          break
        case 'reopen':
          authorizeOwner()
          if (current.status !== 'completed' && current.status !== 'failed') throw new TeamError('only a completed or failed task can reopen', 'TEAM_TASK_INVALID_TRANSITION')
          next = this.withoutOwner({ ...current, status: 'pending' })
          break
        case 'reassign': {
          if (!lead) throw new TeamError('only the Team Lead can reassign tasks', 'TEAM_LEAD_REQUIRED')
          if (current.status !== 'pending' && current.status !== 'in_progress') {
            throw new TeamError(
              'only a pending or in-progress task can be reassigned',
              'TEAM_TASK_INVALID_TRANSITION',
            )
          }
          if (request.owner === undefined) {
            next = this.withoutOwner({ ...current, status: 'pending' })
            break
          }
          if (!taskReady(state, current)) throw new TeamError(`team task "${current.id}" is blocked`, 'TEAM_TASK_BLOCKED')
          next = { ...this.withoutOwner(current), status: 'in_progress', ...await this.resolveAssignee(root, request.owner, signal) }
          break
        }
        case 'delete': {
          authorizeOwner()
          const dependent = state.tasks.find(task =>
            task.status !== 'deleted' && task.id !== current.id && task.blockedBy.includes(current.id))
          if (dependent !== undefined) {
            throw new TeamError(`team task "${current.id}" still blocks "${dependent.id}"`, 'TEAM_TASK_HAS_DEPENDENTS')
          }
          next = { ...current, status: 'deleted' }
          break
        }
        /* v8 ignore next 2 -- TeamTaskAction is closed and every member is handled above. */
        default:
          throw new TeamError(`unsupported task action ${String(request.action)}`, 'TEAM_INVALID_ARGUMENT')
      }
      const task: TeamTaskSnapshot = {
        ...next,
        ...(request.output !== undefined && { output: requiredText(request.output, 'output', 16_384) }),
        revision: current.revision + 1,
      }
      this.assertTaskGraph(state, task)
      const dependencyChange = request.action === 'set_dependencies' || (request.action === 'edit' &&
        (request.reads !== undefined || request.writes !== undefined || request.writeScopes !== undefined))
      const actor = this.ctx.subagents.namesOf(caller).self
      const logChange = (outcome: 'applied' | 'conflict' | 'unconfirmed', blockers: ReturnType<typeof conflicts> = []) => {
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
      if (holds(task) && (request.action === 'claim' || request.action === 'reassign' || request.action === 'edit')) {
        const blocked = conflicts(task, state.tasks.filter(holds))
        if (blocked.length && request.action === 'edit' && current.status === 'in_progress') {
          signal?.throwIfAborted()
          this.ctx.subagents.rootOf(caller)
          logChange('conflict', blocked)
          const wait = { taskId: current.id, revision: current.revision, ...access(task) }
          root.session.append('team/resource-wait', { teamId: state.id, request: wait })
          if (!await this.ctx.sessions.flush(root.session)) throw new TeamError('Check resource wait status', 'TEAM_TASK_PERSISTENCE_UNCONFIRMED')
          const latest = this.journal.state(root)
          const cycle = waitCycle(wait, latest.waits ?? [], latest.tasks)
          const cycleKey = JSON.stringify(cycle.map(t => [t.id, t.revision]).sort())
          if (cycle.length && this.reported.get(current) !== cycleKey) {
            for (const participant of cycle) this.reported.set(participant, cycleKey)
            const text = 'Resource wait cycle: ' + cycle.map(t => t.id).join(' → ') +
              '. Coordinate with send_message. The last requester should stop work safely and release before retrying.'
            for (const id of new Set([root.id, ...cycle.flatMap(t => t.ownerId ? [t.ownerId] : [])])) {
              this.ctx.agents.get(id)?.steer(createUserMessage({
                source: { kind: 'team-notice', teamId: state.id }, content: [{ type: 'text', text }],
              }))
            }
          }
        }
        if (blocked.length) throw new TeamError(JSON.stringify({ conflicts: blocked, next: 'Coordinate via send_message. Retry after release or escalate with a description if negotiation fails.' }), 'TEAM_RESOURCE_CONFLICT')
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
      return projectTaskView(this.journal.state(root), task)
    })
  }

  /** Resolve a task owner through the same durable tree used by Agent discovery. */
  private async resolveAssignee(root: Agent, target: SessionId, signal?: AbortSignal): Promise<{ ownerId: SessionId; ownerName?: string }> {
    if (target === root.id) return { ownerId: target, ownerName: this.ctx.subagents.namesOf(root).self }
    const descendants = await this.ctx.subagents.listDescendants(root.id, signal)
    const member = descendants.find(entry => entry.kind !== 'diagnostic' && entry.mode === 'continuable' && entry.id === target)
    if (member !== undefined) return { ownerId: target, ...member.path === undefined ? {} : { ownerName: member.path } }
    throw new TeamError(`agent "${target}" is not a continuable descendant of this task board's root`, 'TEAM_MEMBER_NOT_FOUND')
  }

  /** Validate and de-duplicate dependency ids against the current task graph. */
  private dependencies(
    values: readonly TeamTaskId[],
    state: TeamState,
    self?: TeamTaskId,
  ): TeamTaskId[] {
    const seen = new Set<TeamTaskId>()
    const result: TeamTaskId[] = []
    for (const id of values) {
      if (id === self) throw new TeamError('a team task cannot block itself', 'TEAM_TASK_DEPENDENCY_CYCLE')
      if (seen.has(id)) throw new TeamError(`duplicate blocker "${id}"`, 'TEAM_INVALID_ARGUMENT')
      const task = state.tasks.find(candidate => candidate.id === id)
      if (task === undefined || task.status === 'deleted') {
        throw new TeamError(`blocker task "${id}" not found`, 'TEAM_TASK_NOT_FOUND')
      }
      seen.add(id)
      result.push(id)
    }
    return result
  }

  /** Map shared task-graph validation onto stable command error codes. */
  private assertTaskGraph(state: TeamState, candidate: TeamTaskSnapshot): void {
    try {
      assertTaskGraphCandidate(state.tasks, candidate)
    } catch (error: unknown) {
      /* v8 ignore next -- the shared validator is the only statement in the try and throws this exact error. */
      if (!(error instanceof TeamTaskGraphError)) throw error
      throw new TeamError(error.message, TASK_GRAPH_ERROR_CODES[error.violation], { cause: error })
    }
  }

  /** Remove both optional owner fields under exactOptionalPropertyTypes. */
  private withoutOwner(task: TeamTaskSnapshot): TeamTaskSnapshot {
    const { ownerId: _ownerId, ownerName: _ownerName, ...without } = task
    return without
  }
}
