/** Choose a compatible set of assignments from one revision of the Team graph. */

import { DependencyIndex } from './dependencies.ts'
import { holds, ResourceIndex } from '../resources.ts'
import type { TeamTaskId, TeamTaskSnapshot } from '../types.ts'

interface DispatchPlan {
  selected: TeamTaskSnapshot[]
  deferredWriters: TeamTaskId[]
}

function select(
  candidates: readonly TeamTaskSnapshot[],
  grants: ResourceIndex,
  age: ReadonlyMap<TeamTaskId, number>,
  threshold: number,
  slots: number,
  dependencies?: DependencyIndex,
): DispatchPlan {
  const peers = new ResourceIndex(candidates)
  const ranked = candidates.map((task) => {
    const bypasses = age.get(task.id) ?? 0
    const priority = bypasses >= threshold ? bypasses : 0
    const unlocks = dependencies?.unlocks(task.id).length ?? 0
    return { task, priority, pressure: peers.pressure(task), unlocks }
  }).sort((a, b) => b.priority - a.priority || a.pressure - b.pressure || b.unlocks - a.unlocks)

  const selected: TeamTaskSnapshot[] = []
  const deferredWriters: TeamTaskId[] = []
  for (const { task } of ranked) {
    if (selected.length < slots && !grants.hasConflict(task)) {
      grants.add(task)
      selected.push(task)
    } else if ((task.writes?.length ?? task.writeScopes.length) > 0) {
      deferredWriters.push(task.id)
    }
  }
  return { selected, deferredWriters }
}

/**
 * Plan a dispatch without changing grants, task revisions or writer ages. An aged writer
 * takes priority among eligible tasks. Ties favor fewer overlapping scopes, then more
 * single-blocker dependents, then board order.
 * @param tasks - immutable board snapshots in creation order.
 * @param age - writer bypasses committed in earlier dispatches.
 * @param threshold - bypass count at which a writer receives priority.
 * @param slots - remaining admission capacity.
 * @param dependencies - matching graph for this board, computed from tasks when omitted.
 * @returns selected tasks and the eligible writers bypassed by this batch.
 */
export function planDispatch(
  tasks: readonly TeamTaskSnapshot[],
  age: ReadonlyMap<TeamTaskId, number>,
  threshold: number,
  slots: number,
  dependencies?: DependencyIndex,
): DispatchPlan {
  if (!slots) return { selected: [], deferredWriters: [] }
  const graph = dependencies ?? new DependencyIndex(tasks)
  return select(graph.eligible, new ResourceIndex(tasks.filter(holds)), age, threshold, slots, graph)
}

/**
 * Select a compatible batch from candidates already checked against the board.
 * @param candidates - individually eligible assignments.
 * @param age - writer bypass counts to update after selection.
 * @param threshold - bypass count at which a writer receives priority.
 * @param slots - remaining admission capacity.
 * @returns a maximal compatible batch up to the available slots.
 */
export function pickTasks(
  candidates: TeamTaskSnapshot[],
  age: Map<TeamTaskId, number>,
  threshold: number,
  slots: number,
): TeamTaskSnapshot[] {
  if (!slots) return []
  const { selected, deferredWriters } = select(candidates, new ResourceIndex([]), age, threshold, slots)
  for (const task of selected) age.delete(task.id)
  for (const id of deferredWriters) age.set(id, (age.get(id) ?? 0) + 1)
  return selected
}
