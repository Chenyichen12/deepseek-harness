/** Validate explicit dependencies and check resource admission against the current task graph. */

import type { DependencyIndex } from './graph/dependencies.ts'
import type { TeamConflict, TeamTaskId, TeamTaskSnapshot } from './types.ts'
import { TeamError } from './error.ts'
import { assertProducers } from './graph/products.ts'

/**
 * Validate the complete active task graph after replacing one candidate snapshot.
 * @param current - current task snapshots before the candidate event.
 * @param candidate - new or next-revision task snapshot.
 * @throws {TeamError} when an active dependency is missing, duplicated, self-referential, or cyclic.
 */
export function assertTaskGraphCandidate(
  current: readonly TeamTaskSnapshot[],
  candidate: TeamTaskSnapshot,
): void {
  assertProducers(current, candidate.id, candidate.reads ?? [])
  const tasks = new Map(current.map(task => [task.id, task]))
  tasks.set(candidate.id, candidate)

  for (const task of tasks.values()) {
    if (task.status === 'deleted') continue
    const seen = new Set<TeamTaskId>()
    for (const blockerId of task.blockedBy) {
      if (blockerId === task.id) {
        throw new TeamError(`team task "${task.id}" cannot block itself`, 'TEAM_TASK_DEPENDENCY_CYCLE')
      }
      if (seen.has(blockerId)) {
        throw new TeamError(`team task "${task.id}" repeats blocker "${blockerId}"`, 'TEAM_INVALID_ARGUMENT')
      }
      const blocker = tasks.get(blockerId)
      if (blocker === undefined || blocker.status === 'deleted') {
        throw new TeamError(
          `blocker task "${blockerId}" for "${task.id}" is missing or deleted`,
          blockerId === candidate.id ? 'TEAM_TASK_HAS_DEPENDENTS' : 'TEAM_TASK_NOT_FOUND',
        )
      }
      seen.add(blockerId)
    }
  }

  const visiting = new Set<TeamTaskId>()
  const visited = new Set<TeamTaskId>()
  const visit = (id: TeamTaskId): void => {
    if (visiting.has(id)) {
      throw new TeamError(`task dependency cycle includes "${id}"`, 'TEAM_TASK_DEPENDENCY_CYCLE')
    }
    if (visited.has(id)) return
    const task = tasks.get(id)
    if (task === undefined || task.status === 'deleted') return
    visiting.add(id)
    for (const blockerId of task.blockedBy) visit(blockerId)
    visiting.delete(id)
    visited.add(id)
  }
  for (const task of tasks.values()) visit(task.id)
}

/** Check a claim, reassignment or change to the resources of a running task.
 * @param graph - dependencies before the proposed grant.
 * @param current - task at its expected revision.
 * @param proposed - new assignment or resource declaration.
 * @returns conflicts the caller can resolve by waiting or negotiating.
 * @throws {TeamError} for an unavailable version or an unmet prerequisite on a pending task.
 */
export function grantConflicts(graph: DependencyIndex, current: TeamTaskSnapshot, proposed: TeamTaskSnapshot): TeamConflict[] {
  const pending = current.status === 'pending'
  const issues = pending ? graph.versionIssues(current.id) : graph.missingProducts(proposed, current)
  if (issues.length) {
    throw new TeamError('Requested output is unavailable. Inspect team_resource_get and revise the read. ' +
      JSON.stringify(issues), 'TEAM_RESOURCE_VERSION_UNAVAILABLE')
  }
  if (!pending) return graph.conflicts(current, proposed)
  const conflicts = graph.holders.conflicts(proposed)
  if (!conflicts.length && graph.blockerCount(current.id)) {
    throw new TeamError('Unfinished resource prerequisites: ' + graph.unmet(current.id).join(', '), 'TEAM_TASK_BLOCKED')
  }
  return conflicts
}
