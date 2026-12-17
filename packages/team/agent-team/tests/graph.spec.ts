import { describe, expect, it } from 'vitest'
import { TaskResourceGraph } from '../src/graph/index.ts'
import { DependencyCache, DependencyIndex } from '../src/graph/dependencies.ts'
import { planDispatch } from '../src/graph/dispatch.ts'
import { TeamTaskId, type TeamResource, type TeamResourceRead, type TeamTaskSnapshot } from '../src/types.ts'

const file = (path: string): TeamResource => ({ kind: 'path', type: 'file', path })
const input = file('src/data.js')
const existing = { ...input, version: 'current' } as const
const other = file('src/other.js')
const dir: TeamResource = { ...input, type: 'directory', path: 'src' }
function task(name: string, reads: TeamResourceRead[], writes: TeamResource[]): TeamTaskSnapshot {
  return {
    id: TeamTaskId(name), revision: 1, subject: name, description: name,
    status: 'pending', blockedBy: [], reads, writes, writeScopes: writes.map(r => r.path),
  }
}

const reader = task('consume', [input], [])
const writer = task('produce', [], [input])
const shared = task('shared', [input], [])
const queued = task('other', [], [other])

describe('resource-derived task order', () => {
  it('shares a graph across waiting workers and refreshes it for requests, products and task revisions', () => {
    const cache = new DependencyCache()
    const consumer = { ...task('consumer', [], []), status: 'in_progress' } as const
    const tasks = [consumer, writer]
    const initial = cache.get({ tasks })
    expect(initial.eligible).toEqual([writer])
    const waits = [{ taskId: consumer.id, revision: consumer.revision, suspended: true as const,
      reads: [{ ...input, version: 1 }], writes: [] }]
    const waiting = cache.get({ tasks, waits })
    expect(waiting.unmet(consumer.id)).toEqual([writer.id])
    expect(cache.get({ tasks, waits })).toBe(waiting)

    const products = [{ resource: input, version: 1, taskId: writer.id }]
    const available = cache.get({ tasks, waits, products })
    expect(available.unmet(consumer.id)).toEqual([])
    expect(available.unmet(writer.id)).toEqual([consumer.id])
    const finished = [{ ...consumer, status: 'completed' as const, revision: 2 }, writer]
    expect(cache.get({ tasks: finished, waits, products }).eligible).toEqual([writer])
    expect(cache.get({ tasks, waits, products })).toBe(available)
    expect(waiting.unmet(consumer.id)).toEqual([writer.id])
  })

  it('orders producers before both readers independently of publication order, then admits both', () => {
    for (const tasks of [[reader, writer, shared], [writer, reader, shared], [reader, shared, writer]]) {
      const graph = new TaskResourceGraph({ tasks }, 5)
      expect(graph.index.eligible).toEqual([writer])
      expect(graph.index.unlocks(writer.id)).toEqual([reader.id, shared.id])
      expect(graph.inspect({ taskId: reader.id }).edges).toEqual([{
        from: writer.id, to: reader.id, reason: 'produce', resource: 'path:src/data.js', fromAccess: 'write', toAccess: 'read',
      }])
      const done = tasks.map(t => t === writer ? { ...t, status: 'completed' as const } : t)
      expect(planDispatch(done, new Map(), 8, 2).selected).toEqual([reader, shared])
    }
  })

  it('fills 50 slots with readers and releases a later writer only after the last reader drops the file', () => {
    const readers = Array.from({ length: 50 }, (_, i) => task('reader-' + String(i), [input], []))
    expect(planDispatch(readers, new Map(), 8, 50).selected).toEqual(readers)
    const active = readers.map(t => ({ ...t, status: 'in_progress' as const }))
    const graph = new DependencyIndex([...active, writer])
    expect(graph.blockerCount(writer.id)).toBe(50)
    expect(graph.links).toHaveLength(50)
    const released = active.map(t => ({ ...t, reads: [] }))
    expect(new DependencyIndex([...released.slice(1), active[0]!, writer]).eligible).toEqual([])
    expect(new DependencyIndex([...released, writer]).eligible).toEqual([writer])
  })

  it('places simultaneous current readers before a future write and output consumers after it', () => {
    const a = task('a', [existing], [])
    const b = task('b', [existing], [])
    const graph = new TaskResourceGraph({ tasks: [writer, a, reader, b] }, 5)
    expect(graph.index.eligible).toEqual([a, b])
    expect(graph.index.unmet(writer.id)).toEqual([a.id, b.id])
    expect(graph.inspect({ resource: input }).tasks.filter(t => t.access === 'current').map(t => t.id)).toEqual([a.id, b.id])
    expect(graph.inspect({ taskId: b.id }).edges[0]).toMatchObject({ reason: 'current', from: b.id, to: writer.id })
    expect(graph.index.unmet(reader.id)).toEqual([writer.id])
  })

  it('orders overlapping writers by prerequisites while unrelated siblings remain parallel', () => {
    const broad = { ...task('broad', [], [dir]), blockedBy: [writer.id, queued.id] }
    const graph = new DependencyIndex([broad, writer, queued])
    expect(graph.eligible).toEqual([writer, queued])
    expect(graph.cycles()).toEqual([])
    expect(graph.resourceBlockedBy(broad.id)).toEqual([writer.id, queued.id])
    const next = new DependencyIndex([writer, queued, task('later', [], [dir])])
    expect(next.eligible).toEqual([writer, queued])
    expect(next.unmet(TeamTaskId('later'))).toEqual([writer.id, queued.id])
  })

  it('runs sibling writers together even if a directory writer was published first', () => {
    const broad = task('broad', [], [dir])
    const graph = new DependencyIndex([broad, writer, queued])
    expect(graph.eligible).toEqual([writer, queued])
    expect(graph.resourceBlockedBy(broad.id)).toEqual([writer.id, queued.id])
    expect(new DependencyIndex([broad, { ...writer, blockedBy: [broad.id] }, queued]).cycles()).toEqual([])
  })

  it('reports one conflict per task and requested directory even when several files overlap', () => {
    const holder = { ...task('owner', [input], [other]), status: 'in_progress' } as const
    const active = { ...task('worker', [], []), status: 'in_progress' } as const
    expect(new DependencyIndex([holder, active]).conflicts(active, { ...active, writes: [dir] })).toEqual([
      { resource: 'path:src', taskId: holder.id, owner: holder.id, access: 'write' },
    ])
  })

  it('shows one edge for the same file covered by nested declarations', () => {
    const producer = task('producer', [], [dir, input])
    const graph = new TaskResourceGraph({ tasks: [producer, reader] }, 5)
    const view = graph.inspect({ resource: input, limit: 2 })
    expect(view.edges).toEqual([expect.objectContaining({ resource: 'path:src/data.js', reason: 'produce' })])
    expect(view.nextCursor).toBeUndefined()
  })

  it('keeps failed outputs unresolved until recovery, without reserving a writer slot', () => {
    const failed = { ...writer, status: 'failed' } as const
    const graph = new TaskResourceGraph({ tasks: [reader, failed, queued] }, 2)
    expect(graph.summary).toMatchObject({ ready: 1, running: 0, resourceBlocked: 1, hotspots: 0 })
    expect(graph.index.eligible).toEqual([queued])
    expect(new DependencyIndex([reader, { ...failed, status: 'deleted' }]).eligible).toEqual([reader])
  })

  it('isolates a loop from its consumers and from independent work, then previews breaking it', () => {
    const a = task('a', [other], [input])
    const b = task('b', [input], [other])
    const independent = task('unrelated', [], [file('notes')])
    const graph = new TaskResourceGraph({ tasks: [a, b, reader, independent] }, 5)
    expect(graph.index.cycles()).toEqual([[a.id, b.id]])
    expect(graph.index.eligible).toEqual([independent])
    const view = graph.inspect({ taskId: reader.id })
    expect(view.tasks[0]).not.toHaveProperty('cycle')
    expect(view.tasks[1]?.cycle).toBe(a.id)
    expect(graph.preview(new Map([[b.id, { ...b, reads: [existing] }]]))).toMatchObject({
      before: { cycles: 1 }, after: { cycles: 0 }, gainedReady: [b.id], cyclicTasks: [], applied: false,
    })
    expect(graph.index.cycles()).toHaveLength(1)
  })

  it('explains a denied edit without converting the request into a grant or leaving stale edges', () => {
    const running = { ...reader, status: 'in_progress' } as const
    const grant = { ...queued, status: 'in_progress' } as const
    const waits = [{ taskId: running.id, revision: 1, reads: [input, other], writes: [] }]
    const graph = new TaskResourceGraph({ tasks: [running, grant, writer], waits }, 5)
    expect(graph.inspect({ resource: other })).toMatchObject({
      edges: [{ reason: 'request', from: grant.id, to: running.id }],
    })
    expect(graph.index.unmet(writer.id)).toEqual([running.id])
    const updated = new TaskResourceGraph({ tasks: [{ ...running, revision: 2 }, grant, writer], waits }, 5)
    expect(updated.index.unmet(running.id)).toEqual([])
    expect(updated.inspect({ resource: other }).tasks.map(t => t.id)).toEqual([grant.id])
  })

  it('predicts retries only when the last blocker leaves a live request', () => {
    const peer = { ...task('peer', [], []), status: 'in_progress' } as const
    const first = { ...reader, status: 'in_progress' } as const
    const last = { ...shared, status: 'in_progress' } as const
    const waits = [{ taskId: peer.id, revision: 1, reads: [], writes: [input] }]
    const graph = new TaskResourceGraph({ tasks: [peer, first, last], waits }, 5)
    const changes = new Map<TeamTaskId, TeamTaskSnapshot>([[first.id, { ...first, reads: [] }]])
    expect(graph.preview(changes)).toMatchObject({ gainedReady: [], retryableEdits: [], reblockedEdits: [] })
    changes.set(last.id, { ...last, reads: [] })
    expect(graph.preview(changes)).toMatchObject({ gainedReady: [], retryableEdits: [peer.id], reblockedEdits: [] })
    expect(graph.index.blockerCount(peer.id)).toBe(2)
    changes.set(peer.id, { ...peer, revision: 2 })
    expect(graph.preview(changes).retryableEdits).toEqual([])
  })

  it('identifies a producer that would block a retry again without counting stale requests', () => {
    const peer = { ...task('peer', [], []), status: 'in_progress' } as const
    const stale = { ...peer, id: TeamTaskId('stale'), revision: 2 }
    const waits = [peer, stale].map(t => ({ taskId: t.id, revision: 1, reads: [input], writes: [] }))
    const graph = new TaskResourceGraph({ tasks: [peer, stale, queued], waits }, 5)
    const result = graph.preview(new Map([[queued.id, { ...queued, writes: [input] }]]))
    expect(result).toMatchObject({ gainedReady: [], retryableEdits: [], reblockedEdits: [peer.id] })
  })

  it('pages adjacent nodes and edges and keeps a single chain for identical writes', () => {
    const tasks = Array.from({ length: 12 }, (_, i) => task('t' + String(i), [], [input]))
    const graph = new TaskResourceGraph({ tasks }, 5)
    expect(graph.index.links).toHaveLength(tasks.length - 1)
    const first = graph.inspect({ limit: 6 })
    expect(first.nextCursor).toBe(6)
    const last = graph.inspect({ cursor: 6, limit: 6 })
    expect(last.nextCursor).toBeUndefined()
    expect([...first.edges, ...last.edges]).toEqual(graph.inspect({}).edges)
    expect(graph.inspect({ resource: file('src2/data.js') }).tasks).toEqual([])
    expect(graph.inspect({ resource: dir }).tasks).toHaveLength(12)
    expect(() => graph.inspect({ limit: 0 })).toThrow('limit')
    expect(() => graph.inspect({ taskId: tasks[0]!.id, resource: input })).toThrow('focus')
  })
})
