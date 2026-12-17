/** Admission and settlement of one worker's file calls. Waiting never owns a board transaction. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { addAbortListener } from 'node:events'
import { TeamError } from './error.ts'
import { DependencyIndex } from './graph/dependencies.ts'
import { covers, sameInput } from './graph/narrow.ts'
import { advanceProducts } from './graph/products.ts'
import type { TeamJournal } from './journal.ts'
import { access, overlaps, resourceId, targets } from './resources.ts'
import { declarationsForWorkspace, type TeamTaskBoard } from './task-board.ts'
import type {
  TeamAccessLease, TeamAccessRequest, TeamResource, TeamResourceWrite, TeamTaskGrant, TeamTaskId, TeamTaskSnapshot,
  TeamTaskView, UpdateTeamTaskRequest,
} from './types.ts'

type Mutation = Omit<TeamResourceWrite, 'version'>

function extend(task: TeamTaskSnapshot, request: TeamAccessRequest) {
  const grant = targets(task)
  const writes = request.writes.filter(file => !grant.writes.some(scope => covers(scope, file)))
  const readable = [...grant.reads, ...grant.writes]
  const reads = request.reads.filter(file => file.producer !== undefined || typeof file.version === 'number'
    ? !grant.reads.some(held => sameInput(held, file))
    : !readable.some(scope => covers(scope, file)))
  if (!writes.length && !reads.length) return
  const replacing = new Set(reads.map(resourceId))
  return access({ writes: [...grant.writes, ...writes], reads: [...grant.reads.filter(r => !replacing.has(resourceId(r))), ...reads] })
}

async function untilChange(change: AbortSignal, signal: AbortSignal) {
  const wake = AbortSignal.any([change, signal])
  if (!wake.aborted) await new Promise<void>((resolve) => {
    wake.addEventListener('abort', () => { resolve() }, { once: true })
  })
  signal.throwIfAborted()
}

/** One operation per member may change its grants or settle writes. Other members run independently. */
export class TeamAccess {
  private readonly tails = new WeakMap<Agent, Promise<void>>()
  private readonly inspections = new WeakMap<Agent, { reads: TeamResource[]; done: AbortController }>()
  private readonly lifetime = new AbortController()

  /**
   * @param ctx - live subagent tree and capacity controller.
   * @param journal - serialized authority for grants and products.
   * @param board - checks proposals against the current graph and task revision.
   * @param wake - signal a change in worker capacity or resource availability.
   */
  constructor(private readonly ctx: Context, private readonly journal: TeamJournal,
    private readonly board: TeamTaskBoard, private readonly wake: (root: Agent) => void) {}

  /** Cancel pending access checks when their owning service unloads. */
  dispose(): void {
    this.lifetime.abort()
  }

  private async enter(caller: Agent, signal: AbortSignal) {
    const prior = this.tails.get(caller)
    const next = Promise.withResolvers<void>()
    this.tails.set(caller, next.promise)
    const release = () => {
      if (this.tails.get(caller) === next.promise) this.tails.delete(caller)
      next.resolve()
    }
    if (prior) {
      const aborted = Promise.withResolvers<never>()
      const listener = addAbortListener(signal, () => { aborted.reject(signal.reason) })
      try {
        await Promise.race([prior, aborted.promise])
      } catch (error) {
        void prior.then(release)
        throw error
      } finally {
        listener[Symbol.dispose]()
      }
    }
    try {
      signal.throwIfAborted()
      if (this.ctx.subagents.rootOf(caller) !== caller) await this.ctx.subagents.enterActivation(caller, signal)
    } catch (error) {
      release()
      throw error
    }
    return release
  }

  /** Replace one worker's declarations, retaining the original revision while blocked.
   * @param caller - owner requesting the edit.
   * @param root - live workspace owner.
   * @param request - full desired declarations and compare-and-set revision.
   * @param cancellation - aborts the waiting operation.
   * @returns the committed edit after reacquiring execution capacity.
   */
  async edit(caller: Agent, root: Agent, request: UpdateTeamTaskRequest, cancellation?: AbortSignal): Promise<TeamTaskView> {
    if (request.action !== 'edit' || caller === root) {
      throw new TeamError('Only a worker editing its own task can wait for resources.', 'TEAM_INVALID_ARGUMENT')
    }
    const signal = cancellation ? AbortSignal.any([cancellation, this.lifetime.signal]) : this.lifetime.signal
    const release = await this.enter(caller, signal)
    try {
      return await this.update(caller, root, request, signal)
    } finally {
      release()
    }
  }

  /** Authorize all targets before a file operation. Shared reads never conflict.
   * @param caller - exact actor of the pending operation.
   * @param root - live board owner.
   * @param request - paths touched by one call.
   * @param cancellation - aborts acquisition, never an already committed write.
   * @returns an operation to settle, including for read-only Lead inspection.
   */
  async begin(caller: Agent, root: Agent, request: TeamAccessRequest, cancellation: AbortSignal): Promise<TeamAccessLease> {
    const signal = AbortSignal.any([cancellation, this.lifetime.signal])
    const release = await this.enter(caller, signal)
    let finishScan: (() => Promise<void>) | undefined
    try {
      if (request.scan && (request.writes.length || request.reads.some(r => r.producer !== undefined || typeof r.version === 'number'))) {
        throw new TeamError('A scan only reads the current workspace.', 'TEAM_INVALID_ARGUMENT')
      }
      const desired = declarationsForWorkspace(request.scan
        ? { reads: request.reads.map(target => ({ ...target, version: 'current' })) }
        : request)
      const state = this.journal.state(root)
      if (!state.enabled) throw new TeamError('Agent Teams was disabled during access.', 'TEAM_DISABLED')
      const owned = state.tasks.filter(t => t.ownerId === caller.id && t.status === 'in_progress')
      if (!owned.length && caller === root && !desired.writes.length) {
        if (desired.reads.some(r => r.producer !== undefined || typeof r.version === 'number')) {
          throw new TeamError('Claim a task before selecting an exact product.', 'TEAM_TASK_UNAUTHORIZED')
        }
        const graph = new DependencyIndex(state.tasks, state.waits, state.products)
        if (desired.reads.some(file => graph.holders.overlapping(file, 'write').length)) {
          throw new TeamError('An active writer owns this input. Publish a reading task or wait for release.', 'TEAM_RESOURCE_CONFLICT')
        }
        const done = new AbortController()
        this.inspections.set(root, { reads: desired.reads, done })
        return { finish: (writes) => {
          if (done.signal.aborted) return Promise.resolve()
          this.inspections.delete(root)
          done.abort()
          release()
          return writes.length
            ? Promise.reject(new TeamError('Lead inspection is read-only.', 'TEAM_TASK_UNAUTHORIZED'))
            : Promise.resolve()
        } }
      }
      const candidates = owned.length > 1 ? owned.filter(task => !extend(task, desired)) : owned
      const [task] = candidates
      if (!task || candidates.length !== 1) {
        throw new TeamError('Claim one task for these paths before accessing files. Check team_task_list.', 'TEAM_TASK_UNAUTHORIZED')
      }
      const expansion = extend(task, desired)
      let grant: TeamTaskGrant | undefined
      if (expansion) {
        const changed = await this.update(caller, root, {
          taskId: task.id, expectedRevision: task.revision, action: 'edit',
          ...expansion, waitForResources: caller !== root,
        }, signal)
        const updated = { taskId: task.id, revision: changed.revision, ...access(changed) }
        grant = updated
        if (request.scan) {
          finishScan = async () => {
            const restored = await this.update(caller, root, {
              taskId: task.id, expectedRevision: changed.revision, action: 'edit', reads: targets(task).reads,
            }, this.lifetime.signal)
            Object.assign(updated, { revision: restored.revision, ...access(restored) })
          }
        }
      }
      const inspection = this.inspections.get(root)
      if (inspection && desired.writes.some(file => inspection.reads.some(read => overlaps(read, file)))) {
        const slot = this.ctx.subagents.suspendActivation(caller)
        this.wake(root)
        try {
          await untilChange(inspection.done.signal, signal)
        } finally {
          await slot.resume(signal)
        }
      }
      const unlock = await this.journal.transact(root.id, () => {
        signal.throwIfAborted()
        this.ctx.subagents.rootOf(caller)
        const latest = this.journal.state(root)
        const active = latest.tasks.find(t => t.id === task.id)
        if (!latest.enabled || active?.status !== 'in_progress' || active.ownerId !== caller.id ||
          active.revision !== (grant?.revision ?? task.revision) || latest.waits?.some(w => w.taskId === task.id && w.suspended)) {
          throw new TeamError('Assignment changed before access. Check team_task_get.', 'TEAM_TASK_STALE_REVISION')
        }
        return Promise.resolve(this.journal.holdAssignment(root, task.id))
      })
      const settle = async (writes: readonly Mutation[]) => {
        try {
          await this.commit(caller, root, task.id, desired.writes, writes)
        } finally {
          unlock()
          await finishScan?.()
        }
      }
      let finished: Promise<void> | undefined
      return {
        ...(grant && { grant }),
        finish: writes => finished ??= settle(writes).finally(release),
      }
    } catch (error) {
      try {
        await finishScan?.()
      } finally {
        release()
      }
      throw error
    }
  }

  private async update(caller: Agent, root: Agent, request: UpdateTeamTaskRequest, signal: AbortSignal) {
    try {
      for (;;) {
        try {
          return await this.board.update(caller, root, request, signal)
        } catch (error) {
          if (!(error instanceof TeamError) || error.code !== 'TEAM_RESOURCE_CONFLICT' || !request.waitForResources) throw error
        }
        const slot = this.ctx.subagents.suspendActivation(caller)
        this.wake(root)
        try {
          await this.waitForGrant(caller, root, request, signal)
        } finally {
          await slot.resume(signal)
        }
      }
    } catch (error) {
      if (request.waitForResources) await this.clearWait(caller, root, request)
      throw error
    } finally {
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
        throw new TeamError('The assignment changed while waiting. Stop this operation and check the board.', 'TEAM_TASK_STALE_REVISION')
      }
      const graph = new DependencyIndex(state.tasks, state.waits, state.products)
      if (!graph.blockerCount(task.id) || graph.versionIssues(task.id).length) return
      await untilChange(change, signal)
    }
  }

  private async clearWait(caller: Agent, root: Agent, request: UpdateTeamTaskRequest) {
    await this.journal.transact(root.id, async () => {
      const state = this.journal.state(root)
      const task = state.tasks.find(t => t.id === request.taskId)
      if (task?.ownerId !== caller.id || task.revision !== request.expectedRevision ||
        !state.waits?.some(w => w.taskId === task.id && w.suspended)) return
      await this.journal.appendAndFlush(root, { ...task, revision: task.revision + 1 })
    })
  }

  private async commit(caller: Agent, root: Agent, taskId: TeamTaskId, allowed: readonly TeamResource[], changes: readonly Mutation[]) {
    if (!changes.length) return
    await this.journal.transact(root.id, async () => {
      const state = this.journal.state(root)
      const task = state.tasks.find(t => t.id === taskId)
      if (task?.status !== 'in_progress' || task.ownerId !== caller.id) {
        throw new TeamError('Assignment changed during publication. Check the affected files.', 'TEAM_TASK_STALE_REVISION')
      }
      const mutations = changes.map((change) => {
        const [resource] = declarationsForWorkspace({ writes: [change.resource] }).writes
        if (!resource || resource.type !== 'file' || !allowed.some(scope => covers(scope, resource)) ||
          !targets(task).writes.some(scope => covers(scope, resource))) {
          throw new TeamError('Cannot record a write outside the current file grant.', 'TEAM_TASK_UNAUTHORIZED')
        }
        return { resource, ...(change.deleted && { deleted: change.deleted }) }
      })
      const { writes } = advanceProducts(state.products ?? [], taskId, mutations)
      root.session.append('team/resource-write', { teamId: state.id, taskId, writes })
      await this.journal.flushResources(root)
      this.journal.state(root)
    })
    this.wake(root)
  }
}
