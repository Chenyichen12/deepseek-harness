/** Derive the execution order solely from one board snapshot and its ungranted edits. */
import { TeamError } from '../error.ts'
import { contains, holds, overlaps, ResourceIndex, resourceId, ScopeIndex, targets } from '../resources.ts'
import type {
  TeamConflict, TeamGraphEdge, TeamResource, TeamResourceRead, TeamResourceWait, TeamTaskId, TeamTaskSnapshot,
} from '../types.ts'
import { TaskOrder } from './order.ts'

interface Link {
  edge: TeamGraphEdge
  scope?: TeamResource
  /** Original grant, which can cover a wider scope than the intersection shown on the edge. */
  held?: TeamResource
}

interface Blocker {
  task: TeamTaskSnapshot
  requested: TeamResource
  held: TeamResource
  fromAccess: 'read' | 'write'
  toAccess: 'read' | 'write'
}

/** Use the narrower scope to explain a file overlapping a directory. */
function intersection(left: TeamResource, right: TeamResource): TeamResource {
  return contains(left, right) ? right : left
}

/** Directed execution graph. The indices are disposable and never own grants or task state. */
export class DependencyIndex extends TaskOrder {
  /** Snapshots by identity, including completed tasks for prerequisite checks. */
  readonly byId = new Map<TeamTaskId, TeamTaskSnapshot>()
  /** Resource witnesses and explicit constraints for graph queries. */
  readonly links: Link[] = []
  /** Pending tasks with all prerequisites satisfied, before capacity limits. */
  readonly eligible: TeamTaskSnapshot[]
  /** Only assignments that have acquired grants. */
  readonly holders: ResourceIndex
  private readonly planned: ResourceIndex
  private readonly resourcePredecessors = new Map<TeamTaskId, Set<TeamTaskId>>()

  /**
   * @param tasks - committed task revisions in creation order.
   * @param waits - most recent denied declarations, still separate from the granted sets.
   */
  constructor(tasks: readonly TeamTaskSnapshot[], waits: readonly TeamResourceWait[] = []) {
    super()
    const pending = tasks.filter(task => task.status === 'pending')
    const live = tasks.filter(task => task.status !== 'completed' && task.status !== 'deleted')
    this.holders = new ResourceIndex(live.filter(holds))
    this.planned = new ResourceIndex(live.filter(task => !holds(task)))
    for (const task of tasks) this.byId.set(task.id, task)
    for (const task of pending) {
      for (const id of task.blockedBy) {
        if (this.byId.get(id)?.status !== 'completed') {
          this.add(id, task.id)
          this.links.push({ edge: { from: id, to: task.id, reason: 'explicit' } })
        }
      }
      for (const b of this.blockers(task)) this.block(task, b, 'hold')
      for (const read of targets(task).reads) {
        for (const writer of this.planned.overlapping(read, 'write')) {
          if (writer.id === task.id) continue
          for (const write of targets(writer).writes) {
            if (!overlaps(write, read)) continue
            const scope = intersection(read, write)
            if (read.version === 'current') {
              if (writer.status === 'pending') this.link(task.id, writer.id, 'current', scope, 'read', 'write')
            } else {
              this.link(writer.id, task.id, 'produce', scope, 'write', 'read')
            }
          }
        }
      }
    }
    for (const wait of waits) {
      const task = this.byId.get(wait.taskId)
      if (task?.status !== 'in_progress' || task.revision !== wait.revision) continue
      for (const b of this.blockers({ ...task, ...wait }, task)) this.block(task, b, 'request')
    }
    // A chain per scope suffices for write exclusion. Sibling files keep independent chains.
    const frontier = new ScopeIndex<{ id: TeamTaskId; scope: TeamResource }>()
    const order = live.map(task => ({ id: task.id, pressure: this.planned.writePressure(task) }))
      .sort((a, b) => a.pressure - b.pressure)
    for (const id of this.writerOrder(order.map(item => item.id))) {
      const task = this.task(id)
      if (task.status !== 'pending') continue
      const { writes } = targets(task)
      for (const write of writes) {
        const prior = new Set<{ id: TeamTaskId; scope: TeamResource }>()
        frontier.collect(write, prior)
        for (const entry of prior) {
          this.link(entry.id, id, 'serialize', intersection(write, entry.scope), 'write', 'write')
        }
      }
      for (const scope of writes) frontier.add(scope, scope.type + ':' + resourceId(scope), { id, scope })
    }
    this.eligible = pending.filter(task => !this.blockerCount(task.id))
  }

  /** Resolve a task from this revision.
   * @param id - task to look up.
   * @returns the task, throwing if the id is absent.
   */
  task(id: TeamTaskId): TeamTaskSnapshot {
    const task = this.byId.get(id)
    if (!task) throw new TeamError('Unknown graph task ' + id, 'TEAM_TASK_NOT_FOUND')
    return task
  }

  private link(from: TeamTaskId, to: TeamTaskId, reason: TeamGraphEdge['reason'], scope: TeamResource,
    fromAccess: 'read' | 'write', toAccess: 'read' | 'write', held?: TeamResource) {
    this.add(from, to)
    const ids = this.resourcePredecessors.get(to) ?? new Set<TeamTaskId>()
    ids.add(from)
    this.resourcePredecessors.set(to, ids)
    this.links.push({ edge: { from, to, reason, resource: resourceId(scope), fromAccess, toAccess }, scope, ...(held && { held }) })
  }

  private block(task: TeamTaskSnapshot, b: Blocker, reason: 'hold' | 'request') {
    this.link(b.task.id, task.id, reason, intersection(b.requested, b.held), b.fromAccess, b.toAccess, b.held)
  }

  /** Existing grants take precedence. A new input still needs its planned producer. */
  private *blockers(proposal: TeamTaskSnapshot, current?: TeamTaskSnapshot): Generator<Blocker> {
    const old = current && targets(current)
    const next = targets(proposal)
    for (const toAccess of ['read', 'write'] as const) {
      const declarations: readonly TeamResourceRead[] = toAccess === 'read' ? next.reads : next.writes
      for (const requested of declarations) {
        for (const fromAccess of ['read', 'write'] as const) {
          if (fromAccess === 'read' && toAccess === 'read') continue
          for (const task of this.holders.overlapping(requested, fromAccess)) {
            if (task.id === proposal.id) continue
            const grant = targets(task)
            for (const held of fromAccess === 'read' ? grant.reads : grant.writes) {
              if (overlaps(held, requested)) yield { task, requested, held, fromAccess, toAccess }
            }
          }
        }
        if (!old || old.writes.some(w => contains(w, requested))) continue
        if (toAccess === 'read') {
          if (requested.version === 'current' || old.reads.some(r => r.version === requested.version && contains(r, requested))) continue
          for (const task of this.planned.overlapping(requested, 'write')) {
            for (const held of targets(task).writes) {
              if (overlaps(held, requested)) yield { task, requested, held, fromAccess: 'write', toAccess }
            }
          }
        } else {
          for (const task of this.planned.overlapping(requested, 'read')) {
            const held = targets(task).reads.find(r => r.version === 'current' && overlaps(r, requested))
            if (held && task.status === 'pending') yield { task, requested, held, fromAccess: 'read', toAccess }
          }
        }
      }
    }
  }

  /** Resolve a worker's proposed edit against held and planned access.
   * @param current - current grant.
   * @param proposed - proposed replacement grant.
   * @returns blocking tasks with their requested targets.
   */
  conflicts(current: TeamTaskSnapshot, proposed: TeamTaskSnapshot): TeamConflict[] {
    const conflicts = new Map<string, TeamConflict>()
    for (const { requested, task, fromAccess } of this.blockers(proposed, current)) {
      const resource = resourceId(requested)
      const key = task.id + ':' + resource
      if (conflicts.get(key)?.access === 'write') continue
      conflicts.set(key, { resource, taskId: task.id, owner: task.ownerName ?? task.ownerId ?? task.id, access: fromAccess })
    }
    return [...conflicts.values()]
  }

  /** List blockers inferred from access, independently of explicit prerequisites.
   * @param id - consumer identity.
   * @returns unfinished tasks preceding it by resource access.
   */
  resourceBlockedBy(id: TeamTaskId): TeamTaskId[] {
    return [...this.resourcePredecessors.get(id) ?? []]
  }

  /** Estimate immediate fan-out for dispatch ordering.
   * @param id - prerequisite identity.
   * @returns pending tasks with this single blocker.
   */
  unlocks(id: TeamTaskId): TeamTaskId[] {
    return this.dependents(id).filter(next => this.byId.get(next)?.status === 'pending' && this.blockerCount(next) === 1)
  }
}
