/** Pure task-view derivation shared by the task board and the client projection. */

import { DependencyIndex } from './graph/dependencies.ts'
import { access, targets } from './resources.ts'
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
 * Derive one task view with saved owner identity, readiness, and advisory write overlaps.
 * Only pending and in-progress tasks warn about other in-progress tasks.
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
  const blocked = request ? graph.conflicts(task, { ...task, ...request }) : graph.holders.conflicts(task)
  const warnings = new Set<string>()
  if (task.status === 'pending' || task.status === 'in_progress') {
    for (const write of targets(task).writes) {
      for (const other of graph.holders.overlapping(write, 'write')) {
        if (other.id !== task.id && other.status === 'in_progress') warnings.add(`write scopes overlap with ${other.id}`)
      }
    }
  }
  return {
    ...(products.length && { products }),
    ...(versionIssues.length && { versionIssues }),
    ...(request?.suspended && { suspended: request.suspended }),
    ...(request && { requestedAccess: access(request) }),
    ...(task.output !== undefined && { output: task.output }),
    ...(task.phase !== undefined && { phase: task.phase }),
    ...(task.createdBy && { createdBy: task.createdBy }),
    ...(task.creatorName && { creatorName: task.creatorName }),
    ...(task.parentTaskId && { parentTaskId: task.parentTaskId }),
    ...(task.reads || task.writes || task.writeScopes.length ? access(task) : {}),
    ...(resourceBlockedBy.length && { resourceBlockedBy }),
    ...(resourceBlockedBy.length && blocked.length && { conflicts: blocked }),
    id: task.id,
    revision: task.revision,
    subject: task.subject,
    description: task.description,
    status: task.status,
    blockedBy: [...task.blockedBy],
    writeScopes: [...task.writeScopes],
    ...task.ownerId === undefined ? {} : { ownerId: task.ownerId },
    ...task.ownerName === undefined ? {} : { ownerName: task.ownerName },
    ready: task.status === 'pending' && !graph.blockerCount(task.id),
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
