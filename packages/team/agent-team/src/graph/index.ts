/** Pure operations over the task and resource declarations of one immutable revision. */
import { diagnose } from '../diagnostics.ts'
import { TeamError } from '../error.ts'
import { type access, holds, overlaps, targets } from '../resources.ts'
import type {
  TeamGraphEdge, TeamGraphHold, TeamGraphNode, TeamGraphQuery, TeamGraphResult, TeamGraphSummary, TeamGraphView, TeamResource,
  TeamProduct, TeamResourceWait, TeamTaskId, TeamTaskSnapshot,
} from '../types.ts'
import { DependencyIndex } from './dependencies.ts'

interface Board {
  tasks: readonly TeamTaskSnapshot[]
  waits?: readonly TeamResourceWait[]
  products?: readonly TeamProduct[]
}

function mode(resource: TeamResource, grant: ReturnType<typeof access>): TeamGraphNode['access'] {
  if (grant.writes.some(w => overlaps(w, resource))) return 'write'
  const read = grant.reads.find(r => overlaps(r, resource))
  if (read) return read.version === 'current' ? 'current' : 'read'
}

/** Reconstruct the graph on demand. No scheduler, Session, or file access is required. */
export class TaskResourceGraph {
  /** Ordering shared by graph queries and dispatch. */
  readonly index: DependencyIndex
  private readonly cycles = new Map<TeamTaskId, TeamTaskId>()
  /** Whole-board counts before pagination. */
  readonly summary: TeamGraphSummary

  /**
   * @param board - captured declarations and outstanding edit requests.
   * @param threshold - number of distinct live writers needed to flag a hotspot.
   */
  constructor(private readonly board: Board, private readonly threshold: number) {
    this.index = new DependencyIndex(board.tasks, board.waits, board.products)
    const { ready, dependencyBlocked, resourceBlocked, hotspots } = diagnose(board, 0, threshold, this.index)
    const components = this.index.cycles()
    for (const [first, ...rest] of components) {
      if (first === undefined) continue
      this.cycles.set(first, first)
      for (const id of rest) this.cycles.set(id, first)
    }
    this.summary = {
      pending: board.tasks.filter(t => t.status === 'pending').length,
      running: board.tasks.filter(t => holds(t) &&
        !board.waits?.some(w => w.suspended && w.taskId === t.id && w.revision === t.revision)).length,
      ready, dependencyBlocked, resourceBlocked, cycles: components.length, hotspots: hotspots.length,
    }
  }

  /** Focus on the current constraints of one task or overlapping scope.
   * @param query - optional focus and page. The default returns the first 50 nodes and links.
   * @param pressure - optional measured holds for this revision and resource focus.
   * @returns detached task and edge pages with global counts.
   */
  inspect(query: TeamGraphQuery, pressure?: ReadonlyMap<TeamTaskId, TeamGraphHold>): TeamGraphView {
    const { taskId, resource, cursor = 0, limit = 50 } = query
    if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      (taskId !== undefined && resource !== undefined)) {
      throw new TeamError('Use at most one focus, a nonnegative cursor and a limit from 1 to 100', 'TEAM_INVALID_ARGUMENT')
    }
    if (taskId !== undefined && !this.index.byId.has(taskId)) throw new TeamError('Unknown graph task', 'TEAM_TASK_NOT_FOUND')
    const adjacent = new Set([taskId])
    const end = cursor + limit
    const distinct = new Set<string>()
    const edges: TeamGraphEdge[] = []
    for (const { edge, scope } of this.index.links) {
      if (resource && (!scope || !overlaps(scope, resource))) continue
      if (taskId !== undefined) {
        if (edge.from !== taskId && edge.to !== taskId) continue
        adjacent.add(edge.from)
        adjacent.add(edge.to)
      }
      // Nested declarations can identify the same conflict. Keep one extra edge to detect another page.
      if (distinct.size > end) {
        if (taskId === undefined) break
        continue
      }
      const key = JSON.stringify(edge)
      if (distinct.has(key)) continue
      distinct.add(key)
      if (distinct.size > cursor && distinct.size <= end) edges.push({ ...edge })
    }
    const waits = new Map(this.board.waits?.map(w => [w.taskId, w]))
    const nodes: TeamGraphNode[] = []
    for (const task of this.board.tasks) {
      const { id, revision, status } = task
      if (taskId !== undefined && !adjacent.has(id)) continue
      if (taskId !== id && (status === 'deleted' || status === 'completed')) continue
      const wait = waits.get(id)
      const requested = resource && holds(task) && wait?.revision === revision && mode(resource, wait)
      const granted = resource && mode(resource, targets(task))
      if (resource && !granted && !requested) continue
      const owner = task.ownerName ?? task.ownerId
      const cycle = this.cycles.get(id)
      const hold = pressure?.get(id)
      const blockers = this.index.blockerCount(id)
      const versionIssues = this.index.versionIssues(id)
      nodes.push({
        ...(wait?.suspended && wait.revision === revision && { suspended: wait.suspended }),
        ...(versionIssues.length && { versionIssues }),
        id, revision, status, blockers, ready: status === 'pending' && !blockers,
        dependents: this.index.dependents(id).length, unlocks: this.index.unlocks(id).length,
        ...(owner && { owner }), ...(cycle && { cycle }), ...(hold && { hold: { ...hold } }),
        ...(granted && { access: granted }), ...(requested && { request: requested }),
      })
    }
    nodes.sort((a, b) => Number(b.id === taskId) - Number(a.id === taskId) ||
      Number(!!b.cycle) - Number(!!a.cycle) || (b.hold?.waiterMs ?? 0) - (a.hold?.waiterMs ?? 0) ||
      b.unlocks - a.unlocks || b.dependents - a.dependents)
    return {
      summary: { ...this.summary }, tasks: nodes.slice(cursor, end), edges,
      ...(end < Math.max(nodes.length, distinct.size) && { nextCursor: end }),
    }
  }

  /** Compare a candidate rewrite against the current revision without changing the board.
   * @param changes - validated task replacements. Changed tasks drop any denied request.
   * @returns changes in readiness, individual edit retry opportunities and tasks in dependency cycles.
   */
  preview(changes: ReadonlyMap<TeamTaskId, TeamTaskSnapshot>): TeamGraphResult {
    const waits = (this.board.waits ?? []).filter(w => !changes.has(w.taskId))
    const next = new TaskResourceGraph({
      ...this.board,
      tasks: this.board.tasks.map(task => changes.get(task.id) ?? task), waits,
    }, this.threshold)
    const retryableEdits: TeamTaskId[] = []
    const reblockedEdits: TeamTaskId[] = []
    for (const { taskId, revision } of waits) {
      const task = this.index.byId.get(taskId)
      if (task?.status !== 'in_progress' || task.revision !== revision) continue
      const wasBlocked = this.index.blockerCount(taskId) > 0
      const blocked = next.index.blockerCount(taskId) > 0
      if (wasBlocked && !blocked) retryableEdits.push(taskId)
      if (!wasBlocked && blocked) reblockedEdits.push(taskId)
    }
    const before = new Set(this.index.eligible.map(t => t.id))
    const after = new Set(next.index.eligible.map(t => t.id))
    return {
      applied: false, before: { ...this.summary }, after: { ...next.summary },
      gainedReady: [...after].filter(id => !before.has(id)),
      lostReady: [...before].filter(id => !after.has(id)),
      retryableEdits, reblockedEdits, cyclicTasks: [...next.cycles.keys()],
    }
  }
}
