/** Measure continuous waits on active grants using monotonic milliseconds supplied by the scheduler. */
import { TeamError } from '../error.ts'
import { overlaps, resourceId, targets } from '../resources.ts'
import type { TeamGraphHold, TeamResource, TeamTaskId, TeamTaskSnapshot } from '../types.ts'
import type { DependencyIndex } from './dependencies.ts'

/** Minimum single wait and combined current waiter time required for a Lead decision. */
export interface ResourceReviewPolicy {
  minMs: number
  budgetMs: number
}

/** Schedule a check only when a real wait could qualify for a review. */
export interface TeamHoldTrigger {
  /** @param facts - current waits, capacity and configured thresholds in milliseconds.
   * @returns zero for immediate review, positive integer milliseconds to wait, or undefined until the next board change.
   */
  delay(facts: Readonly<ResourceReviewPolicy & {
    taskId: TeamTaskId
    hold: TeamGraphHold
    availableSlots: number | undefined
    activeRequest: boolean
  }>): number | undefined
}

/** Require both a continuous wait and the cumulative wait budget when work can advance. */
export const defaultHoldTrigger: TeamHoldTrigger = {
  delay({ availableSlots, activeRequest, hold, minMs, budgetMs }) {
    if (availableSlots === 0 && !activeRequest) return
    return Math.max(0, minMs - hold.oldestWaitMs, Math.ceil((budgetMs - hold.waiterMs) / hold.waiting))
  },
}

interface Grant {
  task: TeamTaskId
  scope: TeamResource
  since: number
  waiting: Map<TeamTaskId, number>
  reviewed: boolean
}

interface Review {
  task: TeamTaskId
  hold: TeamGraphHold
}

function grantKey(task: TeamTaskSnapshot, mode: 'read' | 'write', scope: TeamResource) {
  return JSON.stringify([task.id, task.ownerId, mode, scope.type, resourceId(scope)])
}

/** Measure only waiters still present at the sampled revision. */
function measure(grant: Grant, now: number): TeamGraphHold {
  let oldestWaitMs = 0
  let waiterMs = 0
  for (const start of grant.waiting.values()) {
    const elapsed = now - start
    oldestWaitMs = Math.max(oldestWaitMs, elapsed)
    waiterMs += elapsed
  }
  return {
    resource: resourceId(grant.scope), heldMs: now - grant.since, oldestWaitMs,
    waiterMs, waiting: grant.waiting.size, reviewed: grant.reviewed,
  }
}

/** Per-schedule measurements. Reading a graph never starts, advances or acknowledges a review. */
export class ResourceHoldTracker {
  private grants = new Map<string, Grant>()

  /** @param policy - validated thresholds in milliseconds. */
  constructor(private readonly policy: ResourceReviewPolicy) {}

  /** Discard elapsed time across pauses and separate scheduling runs. */
  reset(): void {
    this.grants.clear()
  }

  private sample(graph: DependencyIndex, now: number, cycles: readonly TeamTaskId[][]) {
    const next = new Map<string, Grant>()
    if (!this.policy.budgetMs) return next
    for (const task of graph.byId.values()) {
      if (task.status !== 'in_progress') continue
      const access = targets(task)
      for (const mode of ['read', 'write'] as const) {
        for (const scope of mode === 'read' ? access.reads : access.writes) {
          const key = grantKey(task, mode, scope)
          next.set(key, {
            task: task.id, scope, since: this.grants.get(key)?.since ?? now, waiting: new Map(), reviewed: false,
          })
        }
      }
    }
    if (!next.size) return next
    // Timed reviews concern work waiting only on grants. Cycles have a separate immediate notice.
    const cyclic = new Set(cycles.flat())
    const excluded = new Set(cyclic)
    for (const { edge } of graph.links) {
      if ((edge.reason !== 'hold' && edge.reason !== 'request') || graph.task(edge.from).status !== 'in_progress') {
        excluded.add(edge.to)
      }
    }
    for (const { edge, held } of graph.links) {
      if (!held || !edge.fromAccess || excluded.has(edge.to) || cyclic.has(edge.from)) continue
      const key = grantKey(graph.task(edge.from), edge.fromAccess, held)
      const grant = next.get(key)
      if (!grant) continue
      const previous = this.grants.get(key)
      const since = previous?.waiting.get(edge.to)
      grant.waiting.set(edge.to, since ?? now)
      if (since !== undefined && previous?.reviewed) grant.reviewed = true
    }
    return next
  }

  /** Refresh observed grants and find the next instant when a notice could be due.
   * @param graph - current execution order under the board transaction.
   * @param now - monotonic integer milliseconds.
   * @param options - cycles, free slots, deadline rule and pending reviews. Omit the slot count to assume capacity is available.
   * @returns newly actionable holds and the delay to the next decision, if any.
   */
  update(graph: DependencyIndex, now: number, options: {
    cycles?: readonly TeamTaskId[][]
    availableSlots?: number
    trigger?: TeamHoldTrigger
    pending?: (task: TeamTaskId, resource: TeamGraphHold['resource']) => boolean
  } = {}): { due: Review[]; delay?: number } {
    this.grants = this.sample(graph, now, options.cycles ?? graph.cycles())
    const due: Review[] = []
    let delay = Infinity
    for (const grant of this.grants.values()) {
      if (!grant.waiting.size) continue
      if (grant.reviewed && !options.pending?.(grant.task, resourceId(grant.scope))) continue
      grant.reviewed = false
      const hold = measure(grant, now)
      const remaining = (options.trigger ?? defaultHoldTrigger).delay({
        ...this.policy, taskId: grant.task, hold: { ...hold }, availableSlots: options.availableSlots,
        activeRequest: [...grant.waiting.keys()].some(id => graph.task(id).status === 'in_progress'),
      })
      if (remaining === undefined) continue
      if (!Number.isSafeInteger(remaining) || remaining < 0) {
        throw new TeamError('Return a nonnegative delay in integer milliseconds or undefined', 'TEAM_INVALID_CONFIG')
      }
      if (remaining > 0) delay = Math.min(delay, remaining)
      else {
        grant.reviewed = true
        due.push({ task: grant.task, hold: { ...hold, reviewed: true } })
      }
    }
    due.sort((a, b) => b.hold.waiterMs - a.hold.waiterMs || b.hold.oldestWaitMs - a.hold.oldestWaitMs)
    return { due, ...(Number.isFinite(delay) && { delay }) }
  }

  /** Inspect the most costly still-active grant per holder without changing notification state.
   * @param graph - current board revision.
   * @param now - monotonic integer milliseconds.
   * @param resource - optional resource filter in canonical form.
   * @returns the matching grant with the highest cumulative wait for each task.
   */
  inspect(graph: DependencyIndex, now: number, resource?: TeamResource): Map<TeamTaskId, TeamGraphHold> {
    const result = new Map<TeamTaskId, TeamGraphHold>()
    if (!this.grants.size) return result
    for (const grant of this.sample(graph, now, graph.cycles()).values()) {
      if (!grant.waiting.size || (resource && !overlaps(resource, grant.scope))) continue
      const hold = measure(grant, now)
      const prior = result.get(grant.task)
      if (!prior || hold.waiterMs > prior.waiterMs || (hold.waiterMs === prior.waiterMs && hold.oldestWaitMs > prior.oldestWaitMs)) {
        result.set(grant.task, hold)
      }
    }
    return result
  }
}
