/** Pure task-view derivation shared by the task board and the client projection. */

import { DependencyIndex } from './graph/dependencies.ts'
import { access } from './resources.ts'
import type { TeamState } from './projection.ts'
import type { TeamTaskSnapshot, TeamTaskView } from './types.ts'

/**
 * Whether the explicit prerequisites of one task have completed.
 * @param state - Team state supplying sibling tasks.
 * @param task - durable task snapshot to test.
 * @returns whether the task has no incomplete blockers.
 */
export function explicitPrerequisitesMet(state: TeamState, task: TeamTaskSnapshot): boolean {
  return task.blockedBy.every(id => state.tasks.find(candidate => candidate.id === id)?.status === 'completed')
}

/**
 * Present current resource declarations, including directory writes from older snapshots.
 * @param state - Team state supplying sibling tasks for readiness and overlap checks.
 * @param task - durable task snapshot to view.
 * @param graph - matching graph to share across a list.
 * @returns a detached task view.
 */
export function projectTaskView(state: TeamState, task: TeamTaskSnapshot,
  graph = new DependencyIndex(state.tasks, state.waits, state.products)): TeamTaskView {
  const request = state.waits?.find(w => w.taskId === task.id)
  const products = graph.products.producedBy(task.id)
  const versionIssues = graph.versionIssues(task.id)
  const resourceBlockedBy = graph.resourceBlockedBy(task.id)
  const blocked = resourceBlockedBy.length
    ? request ? graph.conflicts(task, { ...task, ...request }) : graph.holders.conflicts(task)
    : []
  const { writeScopes: _prefixes, ...fields } = task
  return {
    ...fields,
    ...access(task),
    blockedBy: [...task.blockedBy],
    ...(products.length && { products }),
    ...(versionIssues.length && { versionIssues }),
    ...(request?.suspended && { suspended: request.suspended }),
    ...(request && { requestedAccess: access(request) }),
    ...(resourceBlockedBy.length && { resourceBlockedBy }),
    ...(blocked.length && { conflicts: blocked }),
    ready: task.status === 'pending' && !graph.blockerCount(task.id),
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
