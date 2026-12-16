/** Ordering algorithms on the outstanding task dependencies of one board revision. */
import type { TeamTaskId } from '../types.ts'

/** Predecessors and successors are deduplicated even when several resources explain a link. */
export class TaskOrder {
  private readonly before = new Map<TeamTaskId, Set<TeamTaskId>>()
  private readonly after = new Map<TeamTaskId, Set<TeamTaskId>>()

  /** Add a prerequisite.
   * @param from - task that must precede the other.
   * @param to - task that waits.
   */
  protected add(from: TeamTaskId, to: TeamTaskId): void {
    const outgoing = this.after.get(from) ?? new Set<TeamTaskId>()
    const incoming = this.before.get(to) ?? new Set<TeamTaskId>()
    outgoing.add(to)
    incoming.add(from)
    this.after.set(from, outgoing)
    this.before.set(to, incoming)
  }

  /** List tasks that must run first.
   * @param id - task identity.
   * @returns outstanding predecessors, once per task.
   */
  unmet(id: TeamTaskId): TeamTaskId[] {
    return [...this.before.get(id) ?? []]
  }

  /** List tasks directly affected by this task.
   * @param id - task identity.
   * @returns outstanding successors, once per task.
   */
  dependents(id: TeamTaskId): TeamTaskId[] {
    return [...this.after.get(id) ?? []]
  }

  /** Count direct prerequisites without copying the neighbor list.
   * @param id - task identity.
   * @returns the number of distinct remaining blockers.
   */
  blockerCount(id: TeamTaskId): number {
    return this.before.get(id)?.size ?? 0
  }

  /** Choose writer order only where the mandatory constraints are acyclic.
   * @param ids - live tasks in preferred order for otherwise unconstrained writers.
   * @returns an order for orienting otherwise unordered write conflicts.
   */
  writerOrder(ids: TeamTaskId[]): TeamTaskId[] {
    const remaining = new Map<TeamTaskId, number>()
    const ready: TeamTaskId[] = []
    for (const id of ids) {
      const count = this.blockerCount(id)
      if (count) remaining.set(id, count)
      else ready.push(id)
    }
    for (const id of ready) {
      for (const next of this.after.get(id) ?? []) {
        const prior = remaining.get(next)
        if (prior === undefined) throw new Error('Missing prerequisite count for ' + next)
        const count = prior - 1
        if (count) remaining.set(next, count)
        else {
          remaining.delete(next)
          ready.push(next)
        }
      }
    }
    return ready
  }

  /** Find nontrivial strongly connected components without recursive stack growth.
   * @returns cyclic groups, excluding tasks only downstream of a cycle.
   */
  cycles(): TeamTaskId[][] {
    const seen = new Set<TeamTaskId>()
    const finished: TeamTaskId[] = []
    for (const start of this.after.keys()) {
      if (seen.has(start)) continue
      const stack = [{ id: start, next: this.dependents(start) }]
      seen.add(start)
      for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
        const id = frame.next.pop()
        if (id === undefined) {
          finished.push(frame.id)
          stack.pop()
        } else if (!seen.has(id)) {
          stack.push({ id, next: this.dependents(id) })
          seen.add(id)
        }
      }
    }
    const result: TeamTaskId[][] = []
    for (const start of finished.reverse()) {
      if (!seen.delete(start)) continue
      const group = [start]
      for (const id of group) {
        for (const prev of this.before.get(id) ?? []) {
          if (seen.delete(prev)) group.push(prev)
        }
      }
      if (group.length > 1) result.push(group.sort())
    }
    return result
  }
}
