/** Attribute completed writes to active assignments without changing their declarations. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { TeamError } from './error.ts'
import { covers } from './graph/narrow.ts'
import { advanceProducts } from './graph/products.ts'
import type { TeamJournal } from './journal.ts'
import { targets } from './resources.ts'
import type { TeamResourceMutation, TeamTaskId, TeamTaskSnapshot } from './types.ts'
import { workspaceResource } from './workspace.ts'

interface Publication {
  taskId: TeamTaskId
  changes: TeamResourceMutation[]
}

// Keep consecutive writes together so a patch spanning assignments advances directory versions in order.
function publications(owned: TeamTaskSnapshot[], changes: readonly TeamResourceMutation[]) {
  const batches: Publication[] = []
  for (const change of changes) {
    const resource = workspaceResource(change.resource)
    if (resource.type !== 'file') throw new TeamError('Record individual file changes.', 'TEAM_INVALID_ARGUMENT')
    const matching = owned.length === 1 ? owned : owned.filter(task => targets(task).writes.some(scope => covers(scope, resource)))
    const [writer] = matching
    if (!writer || matching.length !== 1) continue
    const previous = batches.at(-1)
    const mutation = { resource, ...(change.deleted && { deleted: change.deleted }) }
    if (previous?.taskId === writer.id) previous.changes.push(mutation)
    else batches.push({ taskId: writer.id, changes: [mutation] })
  }
  return batches
}

/** Publish confirmed mutations for a single assignment or an unambiguous declared writer.
 * @param journal - serializes publications with task and schedule changes.
 * @param root - owner of the shared board.
 * @param caller - agent whose tool made the changes.
 * @param changes - successful file changes in their commit order.
 * @returns whether any product changed.
 */
export function publishWrites(
  journal: TeamJournal, root: Agent, caller: Agent, changes: readonly TeamResourceMutation[],
): Promise<boolean> {
  return journal.transact(root.id, async () => {
    const state = journal.state(root)
    if (!state.enabled) return false
    const owned = state.tasks.filter(t => t.ownerId === caller.id && t.status === 'in_progress' &&
      !state.waits?.some(w => w.taskId === t.id && w.suspended))
    if (!owned.length) return false
    const batches = publications(owned, changes)
    if (!batches.length) return false
    for (const { taskId, changes } of batches) {
      const { writes } = advanceProducts(journal.state(root).products ?? [], taskId, changes)
      root.session.append('team/resource-write', { teamId: state.id, taskId, writes })
    }
    await journal.flushResources(root)
    return true
  })
}
