/** Pure task-view derivation shared by the task board and the client projection. */

import { access, conflicts, holds } from './resources.ts'
import type { TeamState } from './projection.ts'
import type { TeamTaskSnapshot, TeamTaskView } from './types.ts'

/**
 * Whether two normalized file or directory prefixes overlap on path components.
 * @param left - normalized write scope.
 * @param right - normalized write scope.
 * @returns whether either scope contains the other.
 */
function scopesOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

/**
 * Whether every current blocker of one task completed.
 * @param state - Team state supplying sibling tasks.
 * @param task - durable task snapshot to test.
 * @returns whether the task has no incomplete blockers.
 */
export function taskReady(state: TeamState, task: TeamTaskSnapshot): boolean {
  return task.blockedBy.every(id => state.tasks.find(candidate => candidate.id === id)?.status === 'completed')
}

/**
 * Derive one task view with saved owner identity, readiness, and advisory write overlaps.
 * Only pending and in-progress tasks warn about other in-progress tasks.
 * A committing caller may pass its pre-append state because `task` supplies the
 * new value explicitly; blocker readiness, and other task scopes
 * do not change when that snapshot is appended.
 * @param state - Team state supplying sibling tasks for readiness and overlap checks.
 * @param task - durable task snapshot to view.
 * @returns a detached task view.
 */
export function projectTaskView(state: TeamState, task: TeamTaskSnapshot): TeamTaskView {
  const request = state.waits?.find(w => w.taskId === task.id)
  const blocked = task.status === 'pending' || holds(task) ? conflicts(request ? { ...task, ...request } : task, state.tasks.filter(holds)) : []
  const warnings = new Set<string>()
  if (task.status === 'pending' || task.status === 'in_progress') {
    for (const other of state.tasks) {
      if (other.id === task.id || other.status !== 'in_progress') continue
      if (task.writeScopes.some(left => other.writeScopes.some(right => scopesOverlap(left, right)))) {
        warnings.add(`write scopes overlap with ${other.id}`)
      }
    }
  }
  return {
    ...(task.output !== undefined && { output: task.output }),
    ...(task.phase !== undefined && { phase: task.phase }),
    ...(task.createdBy && { createdBy: task.createdBy }),
    ...(task.creatorName && { creatorName: task.creatorName }),
    ...(task.parentTaskId && { parentTaskId: task.parentTaskId }),
    ...(task.reads || task.writes || task.writeScopes.length ? access(task) : {}),
    ...(blocked.length && { conflicts: blocked }),
    id: task.id,
    revision: task.revision,
    subject: task.subject,
    description: task.description,
    status: task.status,
    blockedBy: [...task.blockedBy],
    writeScopes: [...task.writeScopes],
    ...task.ownerId === undefined ? {} : { ownerId: task.ownerId },
    ...task.ownerName === undefined ? {} : { ownerName: task.ownerName },
    ready: task.status === 'pending' && !blocked.length && taskReady(state, task),
    writeScopeWarnings: [...warnings],
  }
}

/**
 * Resolve a task's phase against a named milestone with optional acceptance criteria.
 * @param plan - ordered milestone descriptions.
 * @param phase - full description or unique name preceding a colon.
 * @returns the matching plan entry, or undefined for unknown or ambiguous names.
 */
export function milestoneFor(plan: readonly string[] | undefined, phase: string | undefined): string | undefined {
  if (!phase || !plan) return
  if (plan.includes(phase)) return phase
  const matches = plan.filter(entry => entry.split(/[:：]/u, 1)[0]?.trim() === phase)
  return matches.length === 1 ? matches[0] : undefined
}
