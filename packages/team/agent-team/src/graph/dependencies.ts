/** Derive the execution order solely from one board snapshot and its ungranted edits. */
import { TeamError } from '../error.ts'
import { contains, holds, overlaps, ResourceIndex, resourceId, ScopeIndex, targets } from '../resources.ts'
import type {
  TeamConflict, TeamGraphEdge, TeamProduct, TeamResource, TeamResourceRead, TeamResourceWait, TeamTaskId,
  TeamTaskSnapshot, TeamVersionIssue,
} from '../types.ts'
import { TaskOrder } from './order.ts'
import { ProductIndex } from './products.ts'
import { covers, sameInput } from './narrow.ts'

/** Immutable inputs to the dependency graph, independent of the dispatch schedule. */
export interface GraphInputs {
  tasks: readonly TeamTaskSnapshot[]
  waits?: readonly TeamResourceWait[]
  products?: readonly TeamProduct[]
}

/** Reuse one graph while workers inspect the same board. Old revisions can be collected with their tasks. */
export class DependencyCache {
  private readonly indices = new WeakMap<GraphInputs['tasks'], {
    waits: GraphInputs['waits']
    products: GraphInputs['products']
    index: DependencyIndex
  }>()

  /** Rebuild only when an input collection changes.
   * @param board - current task, request and product snapshots.
   * @returns the shared read-only index for these inputs.
   */
  get(board: GraphInputs): DependencyIndex {
    const { tasks, waits, products } = board
    const hit = this.indices.get(tasks)
    if (hit && hit.waits === waits && hit.products === products) return hit.index
    const index = new DependencyIndex(tasks, waits, products)
    this.indices.set(tasks, { waits, products, index })
    return index
  }
}

interface FutureRead {
  task: TeamTaskSnapshot
  read: TeamResourceRead
  writers: TeamTaskSnapshot[]
}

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
  /** Version and writer lookup for the same revision as the dependency edges. */
  readonly products: ProductIndex
  private readonly planned: ResourceIndex
  private readonly waitingReads = new ScopeIndex<{ task: TeamTaskSnapshot; read: TeamResourceRead }>()
  private readonly resourcePredecessors = new Map<TeamTaskId, Set<TeamTaskId>>()
  private readonly unavailable = new Map<TeamTaskId, TeamVersionIssue[]>()

  /**
   * @param tasks - committed task revisions in creation order.
   * @param waits - most recent denied declarations, still separate from the granted sets.
   * @param products - most recent writes per task and resource, empty on an unmodified board.
   */
  constructor(tasks: readonly TeamTaskSnapshot[], waits: readonly TeamResourceWait[] = [], products: readonly TeamProduct[] = []) {
    super()
    this.products = new ProductIndex(products)
    const pending = tasks.filter(task => task.status === 'pending')
    const live = tasks.filter(task => task.status !== 'completed' && task.status !== 'deleted')
    this.holders = new ResourceIndex(live.filter(holds))
    this.planned = new ResourceIndex(live.filter(task => !holds(task)))
    for (const task of tasks) this.byId.set(task.id, task)

    const future = this.indexPending(pending)
    this.protectWaitingReads(waits)
    this.indexRequests(waits)
    this.orderWriters(live, future)
    this.eligible = pending.filter(task => !this.blockerCount(task.id))
  }

  private indexPending(pending: TeamTaskSnapshot[]): FutureRead[] {
    const future: FutureRead[] = []
    for (const task of pending) {
      for (const id of task.blockedBy) {
        if (this.byId.get(id)?.status !== 'completed') {
          this.add(id, task.id)
          this.links.push({ edge: { from: id, to: task.id, reason: 'explicit' } })
        }
      }
      for (const b of this.blockers(task)) this.block(task, b, 'hold')
      for (const read of targets(task).reads) {
        const writers = this.planned.overlapping(read, 'write').filter(writer => writer.id !== task.id)
        const selection = this.select(task, read, writers)
        if (typeof selection === 'object' && 'reason' in selection) {
          const issues = this.unavailable.get(task.id) ?? []
          issues.push(selection)
          this.unavailable.set(task.id, issues)
          continue
        }
        if (selection === 'future') {
          if (writers.length && !this.holders.overlapping(read, 'write').length) future.push({ task, read, writers })
          continue
        }
        for (const writer of writers) {
          if (typeof selection === 'object' && writer.id !== selection.producer) continue
          for (const write of targets(writer).writes) {
            if (!overlaps(write, read)) continue
            const scope = intersection(read, write)
            if (selection === 'current') {
              if (writer.status === 'pending') this.link(task.id, writer.id, 'current', scope, 'read', 'write')
            } else {
              this.link(writer.id, task.id, 'produce', scope, 'write', 'read')
            }
          }
        }
      }
    }
    return future
  }

  private protectWaitingReads(waits: readonly TeamResourceWait[]) {
    for (const wait of waits) {
      if (!wait.suspended) continue
      const task = this.byId.get(wait.taskId)
      if (task?.status !== 'in_progress' || task.revision !== wait.revision) continue
      for (const read of wait.reads) {
        if (read.version === undefined && read.producer === undefined) continue
        if (targets(task).reads.some(existing => sameInput(existing, read))) continue
        const writers = this.planned.overlapping(read, 'write')
        if (this.select(task, read, writers) !== 'current') continue
        // Protect a newly available version while its suspended consumer reacquires a slot.
        this.waitingReads.add(read, task.id, { task, read })
        for (const writer of writers) {
          if (writer.status === 'pending') this.link(task.id, writer.id, 'current', read, 'read', 'write')
        }
      }
    }
  }

  private indexRequests(waits: readonly TeamResourceWait[]) {
    for (const wait of waits) {
      const task = this.byId.get(wait.taskId)
      if (task?.status !== 'in_progress' || task.revision !== wait.revision) continue
      const proposal = { ...task, ...wait }
      const issues = this.missingProducts(proposal, task)
      if (issues.length) this.unavailable.set(task.id, issues)
      for (const b of this.blockers(proposal, task)) this.block(task, b, 'request')
    }
  }

  /** A chain per scope suffices for write exclusion. Sibling files keep independent chains. */
  private orderWriters(live: TeamTaskSnapshot[], future: FutureRead[]) {
    const frontier = new ScopeIndex<{ id: TeamTaskId; scope: TeamResource }>()
    const order = live.map(task => ({ id: task.id, pressure: this.planned.writePressure(task) }))
      .sort((a, b) => a.pressure - b.pressure)
    const ids = order.map(item => item.id)
    if (future.length) {
      // A file can change several times in one task. Wait for the next writer, then resolve again.
      const rank = new Map(this.writerOrder(ids).map((id, position) => [id, position]))
      const waiting = new Set(future.map(item => item.task.id))
      for (const { task, read, writers } of future) {
        const [first] = writers.sort((a, b) => Number(waiting.has(a.id)) - Number(waiting.has(b.id)) ||
          (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity))
        if (first) this.link(first.id, task.id, 'produce', read, 'write', 'read')
      }
    }
    for (const id of this.writerOrder(ids)) {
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
  }

  private select(task: TeamTaskSnapshot, read: TeamResourceRead, writers: TeamTaskSnapshot[]) {
    if (read.producer === undefined && read.version === undefined) return 'latest' as const
    const candidates = [...writers, ...this.holders.overlapping(read, 'write')]
    return this.products.resolve(read, candidates.filter(writer => writer.id !== task.id).map(writer => writer.id))
  }

  /** Check new selectors before granting a running task's edit.
   * @param task - proposed access on a running assignment.
   * @param current - previous grant, if any. An input already consumed by its writer stays valid for this grant.
   * @returns unmet exact versions that no outstanding writer can provide.
   */
  missingProducts(task: TeamTaskSnapshot, current?: TeamTaskSnapshot): TeamVersionIssue[] {
    const issues: TeamVersionIssue[] = []
    for (const read of targets(task).reads) {
      if (read.producer === undefined && typeof read.version !== 'number') continue
      if (current && targets(current).reads.some(r => sameInput(r, read))) continue
      const result = this.select(task, read, this.planned.overlapping(read, 'write'))
      if (typeof result === 'object' && 'reason' in result) issues.push(result)
    }
    return issues
  }

  /** Explain why a reader cannot consume its selected input.
   * @param id - pending reader.
   * @returns detached diagnostics for products missing from this checkout.
   */
  versionIssues(id: TeamTaskId): TeamVersionIssue[] {
    return (this.unavailable.get(id) ?? []).map(issue => ({ ...issue }))
  }

  override blockerCount(id: TeamTaskId): number {
    return super.blockerCount(id) + (this.unavailable.get(id)?.length ?? 0)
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

  /** Existing grants take precedence. Only new inputs and outputs need checks against planned access. */
  private *blockers(proposal: TeamTaskSnapshot, current?: TeamTaskSnapshot): Generator<Blocker> {
    const old = current && targets(current)
    const next = targets(proposal)
    for (const toAccess of ['read', 'write'] as const) {
      const declarations: readonly TeamResourceRead[] = toAccess === 'read' ? next.reads : next.writes
      for (const requested of declarations) {
        if (toAccess === 'write') yield* this.heldBlockers(proposal, requested, 'read', toAccess)
        yield* this.heldBlockers(proposal, requested, 'write', toAccess)
        if (!old) continue
        if (requested.producer === undefined && typeof requested.version !== 'number' && old.writes.some(w => covers(w, requested))) continue
        if (toAccess === 'read') {
          if (!old.reads.some(r => sameInput(r, requested))) yield* this.producers(proposal, requested)
        } else {
          yield* this.protectedReaders(proposal, requested)
        }
      }
    }
  }

  private *heldBlockers(proposal: TeamTaskSnapshot, requested: TeamResource,
    fromAccess: Blocker['fromAccess'], toAccess: Blocker['toAccess']): Generator<Blocker> {
    for (const task of this.holders.overlapping(requested, fromAccess)) {
      if (task.id === proposal.id) continue
      const grant = targets(task)
      for (const held of fromAccess === 'read' ? grant.reads : grant.writes) {
        if (overlaps(held, requested)) yield { task, requested, held, fromAccess, toAccess }
      }
    }
  }

  private *producers(proposal: TeamTaskSnapshot, requested: TeamResourceRead): Generator<Blocker> {
    const writers = this.planned.overlapping(requested, 'write')
    const selection = this.select(proposal, requested, writers)
    if (selection === 'current') return
    for (const task of writers) {
      if (typeof selection === 'object' && (!('producer' in selection) || selection.producer !== task.id)) continue
      for (const held of targets(task).writes) {
        if (overlaps(held, requested)) yield { task, requested, held, fromAccess: 'write', toAccess: 'read' }
      }
    }
  }

  private *protectedReaders(proposal: TeamTaskSnapshot, requested: TeamResource): Generator<Blocker> {
    const pins = new Set<{ task: TeamTaskSnapshot; read: TeamResourceRead }>()
    this.waitingReads.collect(requested, pins)
    for (const { task, read } of pins) {
      if (task.id !== proposal.id) yield { task, requested, held: read, fromAccess: 'read', toAccess: 'write' }
    }
    for (const task of this.planned.overlapping(requested, 'read')) {
      if (task.status !== 'pending') continue
      const held = targets(task).reads.find(r => overlaps(r, requested) &&
        this.select(task, r, this.planned.overlapping(r, 'write')) === 'current')
      if (held) yield { task, requested, held, fromAccess: 'read', toAccess: 'write' }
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
