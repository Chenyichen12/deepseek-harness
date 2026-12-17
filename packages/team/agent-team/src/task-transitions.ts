/** Task commands over a captured board. No Session, scheduler or subagent calls. */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { TeamError } from './error.ts'
import { holds } from './resources.ts'
import type { TeamTaskSnapshot, UpdateTeamTaskRequest } from './types.ts'
import { requiredText } from './validation.ts'
import { declarationsForWorkspace } from './workspace.ts'

interface Actor {
  id: SessionId
  name: string
  lead: boolean
}

/** Release the assignment while preserving the task's declarations and progress.
 * @param task - task to return to the queue.
 * @returns an unowned pending task.
 */
export function pendingTask(task: TeamTaskSnapshot): TeamTaskSnapshot {
  const { ownerId: _id, ownerName: _name, ...fields } = task
  return { ...fields, status: 'pending' }
}

function assertNever(action: never): never {
  throw new TeamError(`unsupported task action ${String(action)}`, 'TEAM_INVALID_ARGUMENT')
}

/** Check authority and propose the effect of one task action before admission.
 * @param tasks - current tasks for checking explicit prerequisites.
 * @param current - exact revision the caller observed.
 * @param request - action and replacement fields.
 * @param actor - caller's identity and role on this board.
 * @returns the proposed task at its original revision, or a reason to escalate an outstanding wait.
 */
export function proposeTransition(
  tasks: readonly TeamTaskSnapshot[],
  current: TeamTaskSnapshot,
  request: UpdateTeamTaskRequest,
  actor: Actor,
): TeamTaskSnapshot | { escalation: string } {
  const owner = current.ownerId === actor.id
  const authorizeOwner = () => {
    if (!actor.lead && !owner) throw new TeamError('task mutation requires its owner or Team Lead', 'TEAM_TASK_UNAUTHORIZED')
  }
  const ready = (task: TeamTaskSnapshot) =>
    task.blockedBy.every(id => tasks.find(candidate => candidate.id === id)?.status === 'completed')
  if (request.output !== undefined && !['edit', 'yield', 'complete', 'set_dependencies'].includes(request.action)) {
    throw new TeamError('output requires edit, yield, complete or set_dependencies', 'TEAM_INVALID_ARGUMENT')
  }

  switch (request.action) {
    case 'claim':
      if (current.ownerId !== undefined && !owner) {
        throw new TeamError(`team task "${current.id}" is owned by another member`, 'TEAM_TASK_ALREADY_CLAIMED')
      }
      if (current.status !== 'pending') {
        throw new TeamError(`team task "${current.id}" is ${current.status}; claim requires pending`, 'TEAM_TASK_BLOCKED')
      }
      if (!ready(current)) {
        throw new TeamError(`team task "${current.id}" has unfinished dependencies; complete them before claiming`, 'TEAM_TASK_BLOCKED')
      }
      return { ...pendingTask(current), status: 'in_progress', ownerId: actor.id,
        ...(actor.name !== actor.id && { ownerName: actor.name }) }

    case 'release':
      authorizeOwner()
      if (!holds(current)) throw new TeamError('only an in-progress task can be released', 'TEAM_TASK_INVALID_TRANSITION')
      return pendingTask(current)

    case 'yield':
      if (!owner || current.status !== 'in_progress') {
        throw new TeamError('Only the active owner can yield a task', 'TEAM_TASK_UNAUTHORIZED')
      }
      return { ...pendingTask(current), ...declarationsForWorkspace(request, current) }

    case 'edit':
      authorizeOwner()
      if (request.output === undefined && request.phase === undefined &&
        request.subject === undefined && request.description === undefined &&
        request.reads === undefined && request.writes === undefined) {
        throw new TeamError('task edit requires changed text, phase, output or resources', 'TEAM_INVALID_ARGUMENT')
      }
      return {
        ...current,
        ...(request.phase !== undefined && { phase: requiredText(request.phase, 'phase', 200) }),
        ...(request.subject !== undefined && { subject: requiredText(request.subject, 'subject', 200) }),
        ...(request.description !== undefined && { description: requiredText(request.description, 'description', 16_384) }),
        ...declarationsForWorkspace(request, current),
      }

    case 'set_dependencies': {
      authorizeOwner()
      if (request.blockedBy === undefined) throw new TeamError('set_dependencies requires blocked_by', 'TEAM_INVALID_ARGUMENT')
      const next = { ...current, blockedBy: [...request.blockedBy] }
      if (!holds(current) || ready(next)) return next
      if (!owner) throw new TeamError('Ask the worker to stop and yield with set_dependencies', 'TEAM_TASK_BLOCKED')
      return pendingTask(next)
    }

    case 'escalate':
      if (!owner || actor.lead) throw new TeamError('Only the assigned worker can escalate a resource wait', 'TEAM_TASK_UNAUTHORIZED')
      return { escalation: requiredText(request.description ?? '', 'description', 16_384) }

    case 'complete':
      authorizeOwner()
      if (current.status !== 'in_progress') throw new TeamError('only an in-progress task can complete', 'TEAM_TASK_INVALID_TRANSITION')
      if (!ready(current)) throw new TeamError('Resolve unfinished dependencies before completion', 'TEAM_TASK_BLOCKED')
      return { ...current, status: 'completed' }

    case 'reopen':
      authorizeOwner()
      if (current.status !== 'completed' && current.status !== 'failed') {
        throw new TeamError('only a completed or failed task can reopen', 'TEAM_TASK_INVALID_TRANSITION')
      }
      return pendingTask(current)

    case 'reassign':
      if (!actor.lead) throw new TeamError('only the Team Lead can reassign tasks', 'TEAM_LEAD_REQUIRED')
      if (current.status !== 'pending' && current.status !== 'in_progress') {
        throw new TeamError('only a pending or in-progress task can be reassigned', 'TEAM_TASK_INVALID_TRANSITION')
      }
      if (request.owner === undefined) return pendingTask(current)
      if (!ready(current)) throw new TeamError(`team task "${current.id}" is blocked`, 'TEAM_TASK_BLOCKED')
      return { ...pendingTask(current), status: 'in_progress', ownerId: request.owner }

    case 'delete':
      authorizeOwner()
      return { ...current, status: 'deleted' }

    /* v8 ignore next -- every TeamTaskAction is covered above. */
    default: return assertNever(request.action)
  }
}
