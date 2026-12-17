/** Serialized Team transactions over the exact live Lead Session log. */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { TeamProjectionState, TeamState } from './projection.ts'

import { brandString } from '@deepseek-ai/dsh-brand'
import type { TeamId, TeamTaskId, TeamTaskSnapshot } from './types.ts'
import { TeamError } from './error.ts'

/** Owns per-Lead transaction order and committed Team event publication. */
export class TeamJournal {
  private readonly tails = new Map<SessionId, Promise<void>>()
  private readonly changes = new WeakMap<Agent, AbortController>()
  private readonly operations = new WeakMap<Agent, Set<TeamTaskId>>()

  /**
   * @param ctx - Team service context with the injected Session service.
   * @param teamProjectionHandle - Team state registration owned by the Team service.
   */
  constructor(
    private readonly ctx: Context,
    private readonly teamProjectionHandle: ProjectionHandle<TeamProjectionState>,
  ) {}

  /**
   * Read authoritative Team state for one exact live Lead.
   * @param root - exact live Team Lead.
   * @returns current projected state selected by the Lead Team id.
   * @throws {TeamError} `TEAM_STATE_CORRUPT` when the durable Team projection has failed.
   */
  state(root: Agent): TeamState {
    const projection = this.teamProjectionHandle.stateOf(root.session)
    if (projection.failure !== undefined) throw new TeamError(projection.failure, 'TEAM_STATE_CORRUPT')
    return projection
  }

  /** Preserve the assignment from authorization through publication.
   * @param root - board owner.
   * @param id - task checked in this transaction.
   * @returns disposer to call after recording successful mutations.
   */
  holdAssignment(root: Agent, id: TeamTaskId): () => void {
    this.assertIdle(root, id)
    const active = this.operations.get(root) ?? new Set<TeamTaskId>()
    this.operations.set(root, active)
    active.add(id)
    return () => { active.delete(id) }
  }

  /** Reject changes that would invalidate an in-flight operation.
   * @param root - board owner.
   * @param id - task whose declarations or lifecycle would change.
   * @throws TEAM_TASK_BLOCKED if a file tool is still using the grant.
   */
  assertIdle(root: Agent, id: TeamTaskId): void {
    if (this.operations.get(root)?.has(id)) {
      throw new TeamError('Wait for the file operation to settle before changing the task.', 'TEAM_TASK_BLOCKED')
    }
  }

  /** Subscribe before inspecting an outstanding request so a release cannot be missed.
   * @param root - board owner.
   * @returns a one-shot signal for the next change to tasks, products or Team selection.
   */
  changed(root: Agent): AbortSignal {
    const existing = this.changes.get(root)
    if (existing) return existing.signal
    const change = new AbortController()
    this.changes.set(root, change)
    return change.signal
  }

  /** Wake operations waiting outside the transaction queue.
   * @param root - changed board.
   */
  notify(root: Agent): void {
    const pending = this.changes.get(root)
    this.changes.delete(root)
    pending?.abort()
  }

  /** Persist an already appended access request or product before exposing the next grant.
   * @param root - board owner.
   * @returns completion after the resource events reach storage.
   */
  async flushResources(root: Agent): Promise<void> {
    try {
      if (await this.ctx.sessions.flush(root.session)) return
    } catch (cause) {
      throw new TeamError('Resource persistence is unconfirmed. Check the board and files before retrying.',
        'TEAM_TASK_PERSISTENCE_UNCONFIRMED', { cause })
    } finally {
      this.notify(root)
    }
    throw new TeamError('No resource persistence listener. Check the board and files before retrying.',
      'TEAM_TASK_PERSISTENCE_UNCONFIRMED')
  }

  /**
   * Serialize one Lead's asynchronous mutation operation.
   * @param rootId - Lead Session identity selecting the transaction queue.
   * @param operation - complete read-check-append operation.
   * @returns the operation result.
   */
  async transact<T>(rootId: SessionId, operation: () => Promise<T>): Promise<T> {
    const prior = this.tails.get(rootId) ?? Promise.resolve()
    const run = prior.then(operation, operation)
    const tail = run.then(() => undefined, () => undefined)
    this.tails.set(rootId, tail)
    try {
      return await run
    } finally {
      if (this.tails.get(rootId) === tail) this.tails.delete(rootId)
    }
  }

  /**
   * Publish task revisions within one Team transaction, then flush before any worker launch.
   * @param root - live tree root whose Session stores the task.
   * @param revisions - one task update or a batch of reservations.
   * @throws TEAM_TASK_PERSISTENCE_UNCONFIRMED after append when flush fails or has no listener; read the task before retrying.
   */
  async appendAndFlush(root: Agent, revisions: TeamTaskSnapshot | TeamTaskSnapshot[]): Promise<void> {
    const tasks = Array.isArray(revisions) ? revisions : [revisions]
    const first = tasks[0]
    if (!first) return
    for (const task of tasks) this.assertIdle(root, task.id)
    const teamId = brandString<TeamId>(root.id)
    for (const task of tasks) root.session.append('team/task', { version: 3, teamId, task })
    try {
      const participated = await this.ctx.sessions.flush(root.session)
      if (!participated) throw new Error('No session durability listener participated')
    } catch (error: unknown) {
      throw new TeamError(
        tasks.length === 1
          ? `task "${first.id}" revision ${first.revision} is visible, but persistence was not confirmed; read the task before retrying`
          : 'Task changes are visible but persistence is unconfirmed. Inspect the board before resuming.',
        'TEAM_TASK_PERSISTENCE_UNCONFIRMED',
        { cause: error },
      )
    } finally {
      this.notify(root)
    }
  }
}
