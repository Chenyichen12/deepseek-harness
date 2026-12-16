/** Resource matching and derived Team occupancy. */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { TeamConflict, TeamResource, TeamResourceId, TeamResourceRead, TeamResourceView, TeamResourceWait, TeamTaskId, TeamTaskSnapshot } from './types.ts'
import type { DependencyIndex } from './graph/dependencies.ts'
import { TeamError } from './error.ts'
import { writeScope } from './validation.ts'

/** Matching operations for one resource kind. */
export interface TeamResourceDefinition<R extends TeamResource> {
  normalize: (resource: R) => R
  key: (resource: R) => string
  contains: (parent: R, child: R) => boolean
}

const definitions = {
  path: {
    normalize: resource => ({ kind: resource.kind, type: resource.type, path: writeScope(resource.path) }),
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
  return definitions[parent.kind].contains(parent, child)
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
export function access(task: { reads?: readonly TeamResourceRead[]; writes?: readonly TeamResource[]; writeScopes?: readonly string[] }): {
  reads: TeamResourceRead[]
  writes: TeamResource[]
} {
  const unique = (items: readonly TeamResourceRead[], reading: boolean) => {
    const map = new Map<TeamResourceId, TeamResourceRead>()
    for (const item of items) {
      const value: TeamResourceRead = normalize(item)
      const id = resourceId(value)
      const previous = map.get(id)
      if ((!reading && item.version !== undefined) || (previous && previous.version !== item.version)) {
        throw new TeamError('Specify a single version per read and omit version on writes', 'TEAM_INVALID_ARGUMENT')
      }
      if (item.version) value.version = item.version
      if (previous?.type !== 'directory') map.set(id, value)
    }
    return [...map.values()]
  }
  const writes = unique(task.writes ?? (task.writeScopes ?? []).map(path => ({ kind: 'path', type: 'directory', path })), false)
  const reads = unique(task.reads ?? [], true).filter(r => !writes.some(w => w.path === r.path && (w.type === 'directory' || r.type === 'file')))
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
/** Normalize once for an immutable board revision.
 * @param task - immutable task snapshot.
 * @returns shared declarations, never to be mutated.
 */
export function targets(task: TeamTaskSnapshot): ReturnType<typeof access> {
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

type Bucket<T> = Map<string, T>

/** Index the latest entry per caller-supplied key at each overlapping scope. */
export class ScopeIndex<T> {
  private readonly files = new Map<TeamResourceId, Bucket<T>>()
  private readonly directories = new Map<TeamResourceId, Bucket<T>>()
  private readonly descendants = new Map<TeamResourceId, Bucket<T>>()

  /** Insert a distinct membership, or replace the entry at the same key and scope.
   * @param resource - normalized declaration.
   * @param key - membership identity.
   * @param entry - value to return for overlapping queries.
   */
  add(resource: TeamResource, key: string, entry: T): void {
    const append = (map: Map<TeamResourceId, Bucket<T>>, id: TeamResourceId) => {
      const bucket = map.get(id) ?? new Map<string, T>()
      bucket.set(key, entry)
      map.set(id, bucket)
    }
    append(resource.type === 'directory' ? this.directories : this.files, resourceId(resource))
    for (const id of ancestors(resource)) append(this.descendants, id)
  }

  private *matching(resource: TeamResource) {
    const key = resourceId(resource)
    const files = this.files.get(key)
    if (files) yield files
    const directories = this.directories.get(key)
    if (directories) yield directories
    for (const id of ancestors(resource)) {
      const parent = this.directories.get(id)
      if (parent) yield parent
    }
    if (resource.type === 'directory') {
      const children = this.descendants.get(key)
      if (children) yield children
    }
  }

  /** Accumulate entries at overlapping scopes.
   * @param resource - target to look up.
   * @param positions - destination set for matching entries.
   */
  collect(resource: TeamResource, positions: Set<T>): void {
    for (const bucket of this.matching(resource)) {
      for (const position of bucket.values()) positions.add(position)
    }
  }

  /** Count matching memberships except the requesting task.
   * @param resource - target to look up.
   * @param except - task to omit.
   * @returns membership count across matching buckets.
   */
  pressure(resource: TeamResource, except: TeamTaskId): number {
    let count = 0
    for (const bucket of this.matching(resource)) {
      count += bucket.size - Number(bucket.has(except))
    }
    return count
  }
}

function ordered(positions: Set<IndexedTask>): TeamTaskSnapshot[] {
  return [...positions].sort((a, b) => a.position - b.position).map(entry => entry.task)
}

/** Candidate index for one board view or growing dispatch batch. */
export class ResourceIndex {
  private readonly readers = new ScopeIndex<IndexedTask>()
  private readonly writers = new ScopeIndex<IndexedTask>()
  private nextPosition = 0

  /** @param tasks - immutable grants or candidates in board order. */
  constructor(tasks: readonly TeamTaskSnapshot[]) {
    for (const task of tasks) this.add(task)
  }

  /** Append a distinct task to this batch.
   * @param task - immutable snapshot whose id is absent from the index.
   */
  add(task: TeamTaskSnapshot): void {
    const grant = targets(task)
    const entry = { task, position: this.nextPosition++ }
    for (const resource of grant.reads) this.readers.add(resource, task.id, entry)
    for (const resource of grant.writes) this.writers.add(resource, task.id, entry)
  }

  /** Find all declarations of one mode overlapping a resource.
   * @param resource - normalized target.
   * @param mode - indexed declaration mode.
   * @returns matching task snapshots once each in insertion order.
   */
  overlapping(resource: TeamResource, mode: 'read' | 'write'): TeamTaskSnapshot[] {
    const positions = new Set<IndexedTask>()
    const index = mode === 'read' ? this.readers : this.writers
    index.collect(resource, positions)
    return ordered(positions)
  }

  /** Score potential write serialization without counting shared readers.
   * @param task - candidate writer.
   * @returns the number of competing memberships across its write scopes.
   */
  writePressure(task: TeamTaskSnapshot): number {
    let count = 0
    for (const resource of targets(task).writes) count += this.writers.pressure(resource, task.id)
    return count
  }

  /** Score contention without enumerating neighboring tasks. A peer may contribute on several scopes.
   * @param task - proposed assignment, excluded from its own count.
   * @returns sum of competing memberships across matching access scopes.
   */
  pressure(task: TeamTaskSnapshot): number {
    const requested = targets(task)
    let count = this.writePressure(task)
    for (const resource of requested.reads) count += this.writers.pressure(resource, task.id)
    for (const resource of requested.writes) {
      count += this.readers.pressure(resource, task.id)
    }
    return count
  }

  /** Test admission against the index.
   * @param task - proposed assignment.
   * @returns whether any other indexed task holds incompatible access.
   */
  hasConflict(task: TeamTaskSnapshot): boolean {
    return this.pressure(task) > 0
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
    return conflicts(task, ordered(positions))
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
 * @param graph - graph of the current task revisions.
 * @param waits - requested changes to existing grants.
 * @returns detached resource views.
 */
export function resources(graph: DependencyIndex, waits: readonly TeamResourceWait[] = []): TeamResourceView[] {
  const rows = new Map<TeamResourceId, TeamResourceView>()
  for (const task of graph.byId.values()) {
    if (task.status === 'deleted') continue
    const { reads, writes } = targets(task)
    for (const resource of [...reads, ...writes]) {
      const id = resourceId(resource)
      const row: TeamResourceView = rows.get(id) ?? {
        id, resource: normalize(resource), readers: [], writers: [], waitingReaders: [], waitingWriters: [],
      }
      if (resource.type === 'directory') row.resource = normalize(resource)
      rows.set(id, row)
      const write = writes.includes(resource)
      if (task.status === 'pending') (write ? row.waitingWriters : row.waitingReaders).push(task.id)
    }
  }
  for (const wait of waits) {
    const task = graph.byId.get(wait.taskId)
    if (!task || !holds(task) || task.revision !== wait.revision) continue
    const blocked = graph.conflicts(task, { ...task, ...wait })
    for (const resource of [...wait.reads, ...wait.writes]) {
      const id = resourceId(resource)
      if (!blocked.some(c => c.resource === id)) continue
      const row: TeamResourceView = rows.get(id) ?? {
        id, resource: normalize(resource), readers: [], writers: [], waitingReaders: [], waitingWriters: [],
      }
      rows.set(id, row)
      const queue = wait.writes.includes(resource) ? row.waitingWriters : row.waitingReaders
      queue.push(task.id)
    }
  }
  for (const row of rows.values()) {
    row.writers = graph.holders.overlapping(row.resource, 'write').map(task => task.id)
    const writers = new Set(row.writers)
    row.readers = graph.holders.overlapping(row.resource, 'read').map(task => task.id).filter(id => !writers.has(id))
  }
  return [...rows.values()]
}
