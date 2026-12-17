/** Resolve read selectors against the current workspace and observed task outputs. */
import { ancestorResources, resourceId } from '../resources.ts'
import { TeamError } from '../error.ts'
import type {
  TeamProduct, TeamResource, TeamResourceId, TeamResourceRead, TeamResourceWrite, TeamTaskId, TeamTaskSnapshot, TeamVersionIssue,
} from '../types.ts'

/** Require a named producer to exist before a task or a wait can refer to it.
 * @param tasks - preceding task records, including tombstones with published outputs.
 * @param consumer - task requesting access.
 * @param reads - requested input declarations.
 */
export function assertProducers(tasks: readonly TeamTaskSnapshot[], consumer: TeamTaskId, reads: readonly TeamResourceRead[]): void {
  for (const { producer } of reads) {
    if (producer === undefined) continue
    if (producer === consumer) throw new TeamError('A task cannot depend on its own output', 'TEAM_TASK_DEPENDENCY_CYCLE')
    if (!tasks.some(task => task.id === producer)) {
      throw new TeamError('Unknown output producer ' + producer, 'TEAM_TASK_NOT_FOUND')
    }
  }
}

/** Number actual file changes in commit order, including repeated changes to one file.
 * @param products - last confirmed versions per resource and producer.
 * @param taskId - owner of this publication.
 * @param changes - successful file mutations. Supplied versions must match replay.
 * @returns the numbered file writes and the resulting file and directory heads for this task.
 */
export function advanceProducts(products: readonly TeamProduct[], taskId: TeamTaskId,
  changes: readonly (Omit<TeamResourceWrite, 'version'> & { version?: number })[]): {
  writes: TeamResourceWrite[]
  changed: Map<TeamResourceId, TeamProduct>
} {
  const latest = new ProductIndex(products)
  const changed = new Map<TeamResourceId, TeamProduct>()
  function advance(resource: TeamResource, deleted?: true) {
    const id = resourceId(resource)
    const previous = changed.get(id) ?? latest.head(resource)
    const version = (previous?.version ?? 0) + 1
    if (!Number.isSafeInteger(version)) throw new TeamError('Resource version exhausted.', 'TEAM_RESOURCE_VERSION_LIMIT')
    const write = { resource, version, ...(deleted && { deleted }) }
    changed.set(id, { ...write, taskId, ...(previous && { previousWriterTaskId: previous.taskId }) })
    return write
  }
  const writes = changes.map((change) => {
    const write = advance(change.resource, change.deleted)
    if (change.version !== undefined && change.version !== write.version) {
      throw new TeamError('Team resource "' + resourceId(change.resource) + '" version is not contiguous', 'TEAM_STATE_CORRUPT')
    }
    for (const directory of ancestorResources(change.resource)) advance(directory)
    return write
  })
  return { writes, changed }
}

/** The latest product of each task remains addressable after release or deletion. */
export class ProductIndex {
  private readonly latest = new Map<TeamResourceId, TeamProduct>()
  private readonly outputs = new Map<TeamTaskId, TeamProduct[]>()

  /** @param products - last write of each task to each resource, in any order. */
  constructor(products: readonly TeamProduct[]) {
    for (const product of products) {
      const id = resourceId(product.resource)
      if ((this.latest.get(id)?.version ?? 0) < product.version) this.latest.set(id, product)
      const outputs = this.outputs.get(product.taskId) ?? []
      outputs.push(product)
      this.outputs.set(product.taskId, outputs)
    }
  }

  /** Find the version currently present or deleted at a resource.
   * @param target - normalized resource.
   * @returns the last confirmed write, absent for the initial workspace.
   */
  head(target: TeamResource): TeamProduct | undefined {
    return this.latest.get(resourceId(target))
  }

  /** Include products whose producers released their grants.
   * @returns one head per modified resource.
   */
  heads(): Iterable<TeamProduct> {
    return this.latest.values()
  }

  /** List products of a task independently of its current declarations.
   * @param task - producing task.
   * @returns detached output versions, retaining only the last write per resource.
   */
  producedBy(task: TeamTaskId): TeamResourceWrite[] {
    return (this.outputs.get(task) ?? []).map(({ resource, version, deleted }) => ({
      resource: { ...resource }, version, ...(deleted && { deleted }),
    }))
  }

  /** Locate a particular output without treating an unrelated write as a substitute.
   * @param read - requested input.
   * @param writers - outstanding tasks able to change this input, excluding the reader.
   * @returns ordering relative to pending writers, a selected writer or an unavailable version.
   */
  resolve(read: TeamResourceRead, writers: readonly TeamTaskId[]):
    'latest' | 'current' | 'future' | { producer: TeamTaskId } | TeamVersionIssue {
    if (read.version === 'current') return 'current'
    if (read.version === undefined && read.producer === undefined) return 'latest'
    const head = this.head(read)
    const version = head?.version ?? 0
    const resource = resourceId(read)
    const issue = (reason: TeamVersionIssue['reason']): TeamVersionIssue =>
      ({ resource, version, ...(head && { lastWriterTaskId: head.taskId }), reason })
    if (read.producer !== undefined) {
      if (writers.includes(read.producer)) return { producer: read.producer }
      if (head?.taskId !== read.producer) {
        const overwritten = this.outputs.get(read.producer)?.some(write => resourceId(write.resource) === resource)
        return issue(overwritten ? 'superseded' : 'missing')
      }
    } else if (read.version !== undefined) {
      if (read.version < version) return issue('superseded')
      if (read.version > version) return writers.length ? 'future' : issue('missing')
    }
    if (head?.deleted) return issue('deleted')
    if (head && head.resource.type !== read.type) return issue('missing')
    return 'current'
  }
}
