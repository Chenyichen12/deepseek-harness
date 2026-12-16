/** Derive pressure from active grants, denied changes and runnable declarations. */
import type { TeamState } from './projection.ts'
import { access, conflicts, holds, contains, resourceId } from './resources.ts'
import { taskReady } from './task-view.ts'
import type { TeamDiagnostics, TeamResource, TeamResourceId, TeamTaskId } from './types.ts'

/** Minimum concurrent writer count for new schedules without an override. */
export const DEFAULT_WRITE_HOTSPOT_THRESHOLD = 5

/** Count distinct blocked tasks and rank overlapping writers by scope.
 * @param state - current board, including denied access requests.
 * @param available - remaining activation capacity after reservations.
 * @param writeHotspotThreshold - minimum distinct writers sharing a scope.
 * @returns current dispatch opportunities and contention.
 */
export function diagnose(state: TeamState, available: number, writeHotspotThreshold: number): TeamDiagnostics {
  const holders = state.tasks.filter(holds)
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
    add(task.id, access(task).writes)
    if (task.status !== 'pending') continue
    if (!taskReady(state, task)) dependencyBlocked++
    else if (conflicts(task, holders).length) resourceBlocked++
    else ready++
  }
  for (const wait of state.waits ?? []) {
    const task = holders.find(item => item.id === wait.taskId)
    if (!task) continue
    add(task.id, wait.writes)
    if (conflicts({ ...task, ...wait }, holders).length) resourceBlocked++
  }
  const hotspots: TeamDiagnostics['hotspots'] = []
  for (const [resource, { target, writers }] of scopes) {
    const group = new Set(writers)
    for (const other of scopes.values()) {
      if (other.target !== target && contains(target, other.target)) {
        for (const id of other.writers) group.add(id)
      }
    }
    if (group.size >= writeHotspotThreshold) hotspots.push({ resource, writers: [...group].sort() })
  }
  hotspots.sort((a, b) => b.writers.length - a.writers.length)
  return { available, ready, resourceBlocked, dependencyBlocked, hotspots }
}
