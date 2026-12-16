/** Derive pressure from active grants, denied changes and runnable declarations. */
import type { TeamResourceWait, TeamTaskSnapshot } from './types.ts'
import { ancestors, contains, holds, targets, resourceId } from './resources.ts'
import { DependencyIndex } from './graph/dependencies.ts'
import type { TeamDiagnostics, TeamResource, TeamResourceId, TeamTaskId } from './types.ts'

/** Minimum concurrent writer count for new schedules without an override. */
export const DEFAULT_WRITE_HOTSPOT_THRESHOLD = 5

/** Count distinct blocked tasks and rank overlapping writers by scope.
 * @param state - current board, including denied access requests.
 * @param available - remaining activation capacity after reservations.
 * @param writeHotspotThreshold - minimum distinct writers sharing a scope.
 * @param graph - graph of the same revision when available.
 * @returns current dispatch opportunities and contention.
 */
export function diagnose(state: { tasks: readonly TeamTaskSnapshot[]; waits?: readonly TeamResourceWait[] }, available: number,
  writeHotspotThreshold: number, graph = new DependencyIndex(state.tasks, state.waits)): TeamDiagnostics {
  const scopes = new Map<TeamResourceId, { target: TeamResource; writers: Set<TeamTaskId> }>()
  const add = (id: TeamTaskId, targets: readonly TeamResource[]) => {
    for (const target of targets) {
      const key = resourceId(target)
      const scope = scopes.get(key) ?? { target, writers: new Set<TeamTaskId>() }
      if (contains(target, scope.target)) scope.target = target
      scope.writers.add(id)
      scopes.set(key, scope)
    }
  }
  let ready = 0
  let resourceBlocked = 0
  let dependencyBlocked = 0
  for (const task of state.tasks) {
    if (task.status !== 'pending' && !holds(task)) continue
    add(task.id, targets(task).writes)
    if (task.status !== 'pending') continue
    if (task.blockedBy.some(id => graph.byId.get(id)?.status !== 'completed')) dependencyBlocked++
    else if (graph.resourceBlockedBy(task.id).length) resourceBlocked++
    else ready++
  }
  for (const wait of state.waits ?? []) {
    const task = graph.byId.get(wait.taskId)
    if (!task || !holds(task) || task.revision !== wait.revision) continue
    add(task.id, wait.writes)
    if (graph.resourceBlockedBy(task.id).length) resourceBlocked++
  }
  const hotspots: TeamDiagnostics['hotspots'] = []
  for (const { target, writers } of scopes.values()) {
    for (const key of ancestors(target)) {
      const parent = scopes.get(key)
      if (parent && contains(parent.target, target)) {
        for (const id of writers) parent.writers.add(id)
      }
    }
  }
  for (const [resource, { writers }] of scopes) {
    if (writers.size >= writeHotspotThreshold) hotspots.push({ resource, writers: [...writers].sort() })
  }
  hotspots.sort((a, b) => b.writers.length - a.writers.length)
  return { available, ready, resourceBlocked, dependencyBlocked, hotspots }
}
