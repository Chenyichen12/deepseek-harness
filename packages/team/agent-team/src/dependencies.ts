/** Batch dependency checks for one immutable board revision. */
import type { TeamState } from './projection.ts'
import type { TeamTaskSnapshot } from './types.ts'

/** Collect pending work whose direct prerequisites have finished, preserving creation order.
 * @param state - validated board, without missing or cyclic dependencies.
 * @returns pending tasks eligible for resource checks.
 */
export function readyTasks(state: TeamState): TeamTaskSnapshot[] {
  const completed = new Set(state.tasks.filter(task => task.status === 'completed').map(task => task.id))
  return state.tasks.filter(task => task.status === 'pending' && task.blockedBy.every(id => completed.has(id)))
}
