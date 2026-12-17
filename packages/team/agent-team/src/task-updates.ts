/** Coordinate explicit task edits with the subagent's execution slot. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { TeamError } from './error.ts'
import { DependencyIndex } from './graph/dependencies.ts'
import type { TeamJournal } from './journal.ts'
import type { TeamTaskBoard } from './task-board.ts'
import type { TeamTaskView, UpdateTeamTaskRequest } from './types.ts'

/** A blocked edit keeps its revision and releases capacity between board transactions. */
export class TaskUpdates {
  private readonly pending = new WeakSet<Agent>()
  private readonly lifetime = new AbortController()

  /**
   * @param ctx - live subagent tree and capacity controller.
   * @param journal - changes to task ownership, versions and grants.
   * @param board - validates and commits one update attempt.
   * @param wake - schedule newly eligible work after changes to capacity or grants.
   */
  constructor(private readonly ctx: Context, private readonly journal: TeamJournal,
    private readonly board: TeamTaskBoard, private readonly wake: (root: Agent) => void) {}

  /** Cancel pending requests when the service unloads. */
  dispose(): void {
    this.lifetime.abort()
  }

  /** Apply one task update, retrying an explicit waiting edit after its prerequisites clear.
   * @param caller - member requesting the change.
   * @param root - owner of the shared board.
   * @param request - desired transition and expected revision.
   * @param cancellation - aborts a pending edit.
   * @returns the committed task or the unchanged task on escalation.
   */
  async run(caller: Agent, root: Agent, request: UpdateTeamTaskRequest, cancellation?: AbortSignal): Promise<TeamTaskView> {
    const signal = cancellation ? AbortSignal.any([cancellation, this.lifetime.signal]) : this.lifetime.signal
    if (request.waitForResources) {
      if (request.action !== 'edit' || caller === root) {
        throw new TeamError('Only a worker editing its own task can wait for resources.', 'TEAM_INVALID_ARGUMENT')
      }
      if (this.pending.has(caller)) {
        throw new TeamError('Finish the outstanding worker edit before requesting another.', 'TEAM_TASK_BLOCKED')
      }
      this.pending.add(caller)
    }
    try {
      if (request.waitForResources) await this.ctx.subagents.enterActivation(caller, signal)
      for (;;) {
        const result = await this.board.update(caller, root, request, signal)
        if (result !== 'suspended') return result
        const slot = this.ctx.subagents.suspendActivation(caller)
        this.wake(root)
        try {
          await this.waitForGrant(caller, root, request, signal)
        } finally {
          await slot.resume(signal)
        }
      }
    } catch (error) {
      if (request.waitForResources) await this.withdraw(caller, root, request)
      throw error
    } finally {
      if (request.waitForResources) this.pending.delete(caller)
      this.wake(root)
    }
  }

  private async waitForGrant(caller: Agent, root: Agent, request: UpdateTeamTaskRequest, signal: AbortSignal) {
    for (;;) {
      signal.throwIfAborted()
      const change = this.journal.changed(root)
      const state = this.journal.state(root)
      if (!state.enabled) throw new TeamError('Team mode ended the resource wait.', 'TEAM_DISABLED')
      const wait = state.waits?.find(w => w.taskId === request.taskId && w.suspended)
      const task = state.tasks.find(t => t.id === request.taskId)
      if (!wait || task?.ownerId !== caller.id || task.revision !== request.expectedRevision) {
        throw new TeamError('The assignment changed while waiting. Stop work and check the board.', 'TEAM_TASK_STALE_REVISION')
      }
      const graph = new DependencyIndex(state.tasks, state.waits, state.products)
      if (!graph.blockerCount(task.id) || graph.versionIssues(task.id).length) return
      const wake = AbortSignal.any([change, signal])
      if (!wake.aborted) await new Promise<void>((resolve) => {
        wake.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }
  }

  private async withdraw(caller: Agent, root: Agent, request: UpdateTeamTaskRequest) {
    await this.journal.transact(root.id, async () => {
      const state = this.journal.state(root)
      const task = state.tasks.find(t => t.id === request.taskId)
      if (task?.ownerId !== caller.id || task.revision !== request.expectedRevision ||
        !state.waits?.some(w => w.taskId === task.id && w.suspended)) return
      await this.journal.appendAndFlush(root, { ...task, revision: task.revision + 1 })
    })
  }
}
