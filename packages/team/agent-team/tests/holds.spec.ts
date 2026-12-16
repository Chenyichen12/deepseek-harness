/** Resource review deadlines and evidence against deterministic board revisions. */
import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { DependencyIndex } from '../src/graph/dependencies.ts'
import { ResourceHoldTracker } from '../src/graph/holds.ts'
import { TeamTaskId, type TeamResource, type TeamResourceWait, type TeamTaskSnapshot } from '../src/types.ts'

const src: TeamResource = { kind: 'path', type: 'directory', path: 'src' }
const left: TeamResource = { kind: 'path', type: 'file', path: 'src/left.ts' }
const right = { ...left, path: 'src/right.ts' }
const notes = { ...left, path: 'notes' }

function pending(id: string, reads: TeamResource[], writes: TeamResource[] = []): TeamTaskSnapshot {
  return {
    id: TeamTaskId(id), subject: id, description: id, status: 'pending', revision: 1, blockedBy: [],
    reads, writes, writeScopes: writes.map(w => w.path),
  }
}

function running(task: TeamTaskSnapshot, owner: string): TeamTaskSnapshot {
  return { ...task, status: 'in_progress', ownerId: brandString<SessionId>(owner) }
}

const holder = running(pending('owner', [], [src]), 'writer')
const a = pending('a', [left, right])
const b = pending('b', [right])
const policy = { minMs: 40, budgetMs: 150 }

function observe(tracker: ResourceHoldTracker, now: number, tasks: TeamTaskSnapshot[], waits?: TeamResourceWait[]) {
  const graph = new DependencyIndex(tasks, waits)
  return tracker.update(graph, now)
}

describe('Resource hold review', () => {
  it('sums distinct current waiters on the held directory, excluding time before demand and duplicate file edges', () => {
    const tracker = new ResourceHoldTracker(policy)
    expect(observe(tracker, 0, [holder])).toEqual({ due: [] })
    expect(observe(tracker, 100, [holder, a])).toEqual({ due: [], delay: 150 })
    expect(observe(tracker, 160, [holder, a, b])).toEqual({ due: [], delay: 45 })
    const graph = new DependencyIndex([holder, a, b])
    expect(tracker.inspect(graph, 190).get(holder.id)).toEqual({
      resource: 'path:src', heldMs: 190, waiting: 2, waiterMs: 120, oldestWaitMs: 90, reviewed: false,
    })
    expect(tracker.inspect(graph, 190, notes).size).toBe(0)
    expect(observe(tracker, 204, [holder, a, b])).toEqual({ due: [], delay: 1 })
    expect(observe(tracker, 205, [holder, a, b])).toEqual({
      due: [{ task: holder.id, hold: {
        resource: 'path:src', heldMs: 205, waiting: 2, waiterMs: 150, oldestWaitMs: 105, reviewed: true,
      } }],
    })
    expect(observe(tracker, 1000, [{ ...holder, revision: 2, description: 'progress' }, a, b])).toEqual({ due: [] })
    expect(tracker.inspect(graph, 1000).get(holder.id)?.reviewed).toBe(true)
  })

  it('rechecks undelivered reviews and rejects invalid delay values', () => {
    const tracker = new ResourceHoldTracker(policy)
    const graph = new DependencyIndex([holder, a, b])
    const immediate = { delay: () => 0 }
    expect(tracker.update(graph, 0, { trigger: immediate }).due).toHaveLength(1)
    expect(tracker.update(graph, 10, { pending: () => true })).toEqual({ due: [], delay: 65 })
    expect(tracker.update(graph, 75).due).toHaveLength(1)
    expect(tracker.update(graph, 76, { trigger: immediate })).toEqual({ due: [] })
    for (const ms of [-1, 0.5, Infinity]) {
      const trigger = { delay: () => ms }
      expect(() => tracker.update(graph, 77, { trigger, pending: () => true })).toThrow('nonnegative delay')
    }
  })

  it('requires a continuous minimum wait even with 50 consumers and rearms after demand disappears', () => {
    const tracker = new ResourceHoldTracker(policy)
    const busy = [holder, ...Array.from({ length: 50 }, (_, i) => pending('reader' + String(i), [left]))]
    expect(observe(tracker, 20, busy).delay).toBe(40)
    expect(observe(tracker, 59, busy)).toEqual({ due: [], delay: 1 })
    expect(observe(tracker, 60, busy).due).toHaveLength(1)
    expect(observe(tracker, 61, [holder])).toEqual({ due: [] })
    expect(observe(tracker, 62, busy)).toEqual({ due: [], delay: 40 })
    expect(observe(tracker, 102, busy).due).toHaveLength(1)
    tracker.reset()
    expect(observe(tracker, 500, busy).delay).toBe(40)
  })

  it('defers pending work at capacity but still reviews denied edits of active workers', () => {
    const tracker = new ResourceHoldTracker(policy)
    const graph = new DependencyIndex([holder, a])
    expect(tracker.update(graph, 0).delay).toBe(150)
    expect(tracker.update(graph, 50, { availableSlots: 0 })).toEqual({ due: [] })
    expect(tracker.update(graph, 160, { availableSlots: 0 })).toEqual({ due: [] })
    expect(tracker.inspect(graph, 160).get(holder.id)).toMatchObject({ waiterMs: 160, reviewed: false })
    expect(tracker.update(graph, 170, { availableSlots: 1 }).due).toHaveLength(1)
    tracker.reset()
    const peer = running(pending('peer', [], [notes]), 'peer')
    const edit = new DependencyIndex([holder, peer], [{ taskId: peer.id, revision: peer.revision, reads: [left], writes: [notes] }])
    expect(tracker.update(edit, 0, { availableSlots: 0 }).delay).toBe(150)
    expect(tracker.update(edit, 150, { availableSlots: 0 }).due).toHaveLength(1)
  })

  it('removes departed demand and starts a new interval on transfer or a changed scope', () => {
    const tracker = new ResourceHoldTracker(policy)
    expect(observe(tracker, 0, [holder, a, b]).delay).toBe(75)
    expect(observe(tracker, 74, [holder, { ...a, status: 'completed' }, b]).delay).toBe(76)
    expect(observe(tracker, 149, [holder, { ...a, status: 'deleted' }, b]).delay).toBe(1)
    const transferred = running(holder, 'other')
    expect(observe(tracker, 150, [transferred, b])).toEqual({ due: [], delay: 150 })
    const narrowed = { ...transferred, revision: 2, writes: [right] }
    expect(observe(tracker, 299, [narrowed, b])).toEqual({ due: [], delay: 150 })
    expect(observe(tracker, 449, [{ ...narrowed, writes: [] }, b])).toEqual({ due: [] })
    expect(tracker.inspect(new DependencyIndex([b]), 450).size).toBe(0)
  })

  it('ignores shared readers, unstarted producers, explicit prerequisites, cycles and reservations', () => {
    const tracker = new ResourceHoldTracker(policy)
    const read = running(pending('r', [src]), 'r')
    const producer = pending('p', [], [right])
    const cycle = [pending('1', [left, notes], [right]), pending('2', [right], [notes])]
    for (const tasks of [
      [read, a, b], [producer, a], [holder, { ...a, blockedBy: [b.id] }, { ...b, status: 'failed' as const }],
      [holder, ...cycle], [{ ...holder, status: 'dispatching' as const }, a],
    ]) {
      expect(observe(tracker, 0, tasks)).toEqual({ due: [] })
      expect(observe(tracker, 300, tasks)).toEqual({ due: [] })
      tracker.reset()
    }
    const disabled = new ResourceHoldTracker({ ...policy, budgetMs: 0 })
    expect(observe(disabled, 0, [holder, a])).toEqual({ due: [] })
    expect(observe(disabled, 10000, [holder, a])).toEqual({ due: [] })
    expect(disabled.inspect(new DependencyIndex([holder, a]), 10000).size).toBe(0)
  })

  it('considers blocked access edits while preserving peer negotiation time and ignoring stale requests', () => {
    const tracker = new ResourceHoldTracker(policy)
    const reader = running(a, 'reader')
    const requester = running(pending('requester', [], [notes]), 'peer')
    const waits = [{ taskId: requester.id, revision: requester.revision, reads: [], writes: [left, notes] }]
    expect(observe(tracker, 0, [reader, requester], waits).delay).toBe(150)
    expect(observe(tracker, 149, [reader, requester], waits)).toEqual({ due: [], delay: 1 })
    expect(observe(tracker, 150, [reader, requester], waits).due).toMatchObject([
      { task: reader.id, hold: { resource: 'path:src/left.ts', waiting: 1, waiterMs: 150 } },
    ])
    expect(observe(tracker, 200, [reader, { ...requester, revision: 2 }], waits)).toEqual({ due: [] })
    const graph = new DependencyIndex([reader, requester], waits)
    expect(tracker.inspect(graph, 201).get(reader.id)?.reviewed).toBe(false)
  })

  it('ranks separate grants, coalesces simultaneous reviews and never acknowledges by inspection', () => {
    const tracker = new ResourceHoldTracker(policy)
    const owner = { ...holder, writes: [left, right] }
    const graph = new DependencyIndex([owner, a, b])
    observe(tracker, 0, [owner, a, b])
    expect(tracker.inspect(graph, 160).get(owner.id)?.resource).toBe('path:src/right.ts')
    expect(tracker.inspect(graph, 160, left).get(owner.id)).toMatchObject({ waiting: 1, reviewed: false })
    expect(observe(tracker, 160, [owner, a, b]).due.map(review => review.hold.resource))
      .toEqual(['path:src/right.ts', 'path:src/left.ts'])
    expect(observe(tracker, 500, [owner, a, b])).toEqual({ due: [] })
  })
})
