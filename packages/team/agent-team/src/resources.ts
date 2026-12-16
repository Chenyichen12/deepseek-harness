/** Resource matching and derived Team occupancy. */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { TeamConflict, TeamResource, TeamResourceId, TeamResourceView, TeamResourceWait, TeamTaskSnapshot } from './types.ts'
import { writeScope } from './validation.ts'

/** Matching operations for one resource kind. */
export interface TeamResourceDefinition<R extends TeamResource> {
  normalize: (resource: R) => R
  key: (resource: R) => string
  contains: (parent: R, child: R) => boolean
}

const definitions = {
  path: {
    normalize: resource => ({ ...resource, path: writeScope(resource.path) }),
    key: resource => resource.path,
    contains: (parent, child) => parent.path === child.path ||
      (parent.type === 'directory' && child.path.startsWith(parent.path + '/')),
  },
} satisfies { [K in TeamResource['kind']]: TeamResourceDefinition<Extract<TeamResource, { kind: K }>> }

/** Normalize a declaration before writing it to the board.
 * @param resource - requested access target.
 * @returns the canonical resource.
 */
export function normalize(resource: TeamResource): TeamResource {
  return definitions[resource.kind].normalize(resource)
}

/** Identify a resource independently of access mode.
 * @param resource - normalized declaration.
 * @returns its stable key.
 */
export function resourceId(resource: TeamResource): TeamResourceId {
  return brandString<TeamResourceId>(resource.kind + ':' + definitions[resource.kind].key(resource))
}

/** Test directional containment for grouping conflicting declarations.
 * @param parent - candidate grouping scope.
 * @param child - declared resource.
 * @returns whether the parent covers the child.
 */
export function contains(parent: TeamResource, child: TeamResource): boolean {
  return parent.kind === child.kind && definitions[parent.kind].contains(parent, child)
}

/** Test overlap including containment by a directory.
 * @param a - first resource.
 * @param b - second resource.
 * @returns whether the resources share a target.
 */
export function overlaps(a: TeamResource, b: TeamResource): boolean {
  return contains(a, b) || contains(b, a)
}

/** Resolve historical directory prefixes and new declarations.
 * @param task - task or proposed edit.
 * @returns normalized, deduplicated read and write sets.
 */
export function access(task: { reads?: readonly TeamResource[]; writes?: readonly TeamResource[]; writeScopes?: readonly string[] }) {
  const unique = (items: readonly TeamResource[]) => {
    const map = new Map<TeamResourceId, TeamResource>()
    for (const item of items) {
      const value = normalize(item)
      if (map.get(resourceId(value))?.type !== 'directory') map.set(resourceId(value), value)
    }
    return [...map.values()]
  }
  const writes = unique(task.writes ?? (task.writeScopes ?? []).map(path => ({ kind: 'path', type: 'directory', path })))
  const reads = unique(task.reads ?? []).filter(r => !writes.some(w => w.path === r.path && (w.type === 'directory' || r.type === 'file')))
  return { reads, writes }
}

/** Test whether a task holds its declared resources.
 * @param task - current task.
 * @returns whether other tasks must respect the reservation.
 */
export function holds(task: TeamTaskSnapshot): boolean {
  return task.status === 'in_progress' || task.status === 'dispatching'
}

const cache = new WeakMap<TeamTaskSnapshot, ReturnType<typeof access>>()
function targets(task: TeamTaskSnapshot) {
  let result = cache.get(task)
  if (!result) {
    result = access(task)
    cache.set(task, result)
  }
  return result
}

/** Parent scope identities used by the path index. Only declared directories grant descendant access.
 * @param resource - normalized declaration.
 * @returns keys of its strict parent directories.
 */
export function ancestors(resource: TeamResource): TeamResourceId[] {
  const ids: TeamResourceId[] = []
  for (let i = resource.path.indexOf('/'); i !== -1; i = resource.path.indexOf('/', i + 1)) {
    ids.push(resourceId({ ...resource, path: resource.path.slice(0, i), type: 'directory' }))
  }
  return ids
}

interface IndexedTask {
  position: number
  task: TeamTaskSnapshot
}

/** Task positions for one resource and each of its descendant scopes. */
class ScopeIndex {
  private readonly exact = new Map<TeamResourceId, IndexedTask[]>()
  private readonly descendants = new Map<TeamResourceId, IndexedTask[]>()

  add(resource: TeamResource, entry: IndexedTask) {
    const append = (map: Map<TeamResourceId, IndexedTask[]>, id: TeamResourceId) => {
      const bucket = map.get(id)
      if (bucket) bucket.push(entry)
      else map.set(id, [entry])
    }
    append(this.exact, resourceId(resource))
    for (const id of ancestors(resource)) append(this.descendants, id)
  }

  collect(resource: TeamResource, positions: Set<IndexedTask>) {
    const key = resourceId(resource)
    for (const position of this.exact.get(key) ?? []) positions.add(position)
    for (const id of ancestors(resource)) {
      for (const position of this.exact.get(id) ?? []) positions.add(position)
    }
    if (resource.type === 'directory') {
      for (const position of this.descendants.get(key) ?? []) positions.add(position)
    }
  }
}

/** Candidate index for a fixed set of task snapshots in one dispatch round. */
export class ResourceIndex {
  private readonly readers = new ScopeIndex()
  private readonly writers = new ScopeIndex()

  /** @param tasks - immutable grants or candidates in board order. */
  constructor(tasks: readonly TeamTaskSnapshot[]) {
    tasks.forEach((task, position) => {
      const grant = targets(task)
      const entry = { task, position }
      for (const resource of grant.reads) this.readers.add(resource, entry)
      for (const resource of grant.writes) this.writers.add(resource, entry)
    })
  }

  /** Resolve actual overlaps only among tasks sharing a relevant scope.
   * @param task - proposed work or edited task.
   * @returns ordered conflicts matching the direct scan.
   */
  conflicts(task: TeamTaskSnapshot): TeamConflict[] {
    const requested = targets(task)
    const positions = new Set<IndexedTask>()
    for (const resource of requested.reads) this.writers.collect(resource, positions)
    for (const resource of requested.writes) {
      this.readers.collect(resource, positions)
      this.writers.collect(resource, positions)
    }
    return conflicts(task, [...positions].sort((a, b) => a.position - b.position).map(entry => entry.task))
  }
}

/** Compare a candidate against holders or other proposed assignments.
 * @param task - candidate task.
 * @param holders - tasks to compare.
 * @returns actionable conflicts, excluding the task itself.
 */
export function conflicts(task: TeamTaskSnapshot, holders: readonly TeamTaskSnapshot[]): TeamConflict[] {
  const result: TeamConflict[] = []
  const requested = targets(task)
  const all = [...requested.writes, ...requested.reads]
  if (!all.length) return result
  for (const other of holders) {
    if (other.id === task.id) continue
    const held = targets(other)
    for (const resource of all) {
      const writing = held.writes.some(w => overlaps(w, resource))
      if (writing || (requested.writes.includes(resource) && held.reads.some(r => overlaps(r, resource)))) {
        result.push({ resource: resourceId(resource), taskId: other.id, owner: other.ownerName ?? other.ownerId ?? other.id,
          access: writing ? 'write' : 'read' })
      }
    }
  }
  return result
}

/** Derive the shared resource board from non-deleted task declarations.
 * @param tasks - current tasks in creation order.
 * @param waits - requested changes to existing grants.
 * @returns detached resource views.
 */
export function resources(tasks: readonly TeamTaskSnapshot[], waits: readonly TeamResourceWait[] = []): TeamResourceView[] {
  const rows = new Map<TeamResourceId, TeamResourceView>()
  for (const task of tasks) {
    if (task.status === 'deleted') continue
    const { reads, writes } = targets(task)
    for (const resource of [...reads, ...writes]) {
      const id = resourceId(resource)
      const row: TeamResourceView = rows.get(id) ?? {
        id, resource: { ...resource }, readers: [], writers: [], waitingReaders: [], waitingWriters: [],
      }
      if (resource.type === 'directory') row.resource = { ...resource }
      rows.set(id, row)
      const write = writes.includes(resource)
      if (task.status === 'pending') (write ? row.waitingWriters : row.waitingReaders).push(task.id)
    }
  }
  for (const wait of waits) {
    const task = tasks.find(t => t.id === wait.taskId)
    if (!task) continue
    const blocked = conflicts({ ...task, ...wait }, tasks.filter(holds))
    for (const resource of [...wait.reads, ...wait.writes]) {
      const id = resourceId(resource)
      if (!blocked.some(c => c.resource === id)) continue
      const row: TeamResourceView = rows.get(id) ?? {
        id, resource: { ...resource }, readers: [], writers: [], waitingReaders: [], waitingWriters: [],
      }
      rows.set(id, row)
      const queue = wait.writes.includes(resource) ? row.waitingWriters : row.waitingReaders
      queue.push(task.id)
    }
  }
  const holders = tasks.filter(holds)
  for (const row of rows.values()) {
    for (const holder of holders) {
      const grant = targets(holder)
      if (grant.writes.some(target => overlaps(target, row.resource))) row.writers.push(holder.id)
      else if (grant.reads.some(target => overlaps(target, row.resource))) row.readers.push(holder.id)
    }
  }
  return [...rows.values()]
}


/** Trace a cycle closed by the most recent change request.
 * @param request - most recent denied edit.
 * @param waits - outstanding requests.
 * @param tasks - current grants.
 * @returns participants in dependency order, or an empty array.
 */
export function waitCycle(request: TeamResourceWait, waits: readonly TeamResourceWait[], tasks: readonly TeamTaskSnapshot[]) {
  const seen = new Set<string>()
  const path: TeamTaskSnapshot[] = []
  const holders = tasks.filter(holds)
  function visit(wait: TeamResourceWait): boolean {
    if (seen.has(wait.taskId)) return wait.taskId === request.taskId
    seen.add(wait.taskId)
    const task = holders.find(t => t.id === wait.taskId)
    if (!task) return false
    path.push(task)
    for (const conflict of conflicts({ ...task, ...wait }, holders)) {
      const next = waits.find(w => w.taskId === conflict.taskId)
      if (next && visit(next)) return true
    }
    path.pop()
    return false
  }
  return visit(request) ? path : []
}
