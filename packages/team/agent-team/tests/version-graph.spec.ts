import { describe, expect, it } from 'vitest'
import { planDispatch } from '../src/graph/dispatch.ts'
import { TaskResourceGraph } from '../src/graph/index.ts'
import { TeamTaskId, type TeamProduct, type TeamResource, type TeamResourceRead, type TeamTaskSnapshot } from '../src/types.ts'

const file: TeamResource = { kind: 'path', type: 'file', path: 'src/data.json' }
const dir: TeamResource = { kind: 'path', type: 'directory', path: 'src' }

function task(name: string, reads: TeamResourceRead[], writes: TeamResource[] = []): TeamTaskSnapshot {
  return {
    id: TeamTaskId(name), revision: 1, subject: name, description: name, status: 'pending',
    reads, writes, writeScopes: writes.map(resource => resource.path), blockedBy: [],
  }
}

const a = task('A', [], [file])
const b = task('B', [], [file])
const doneA = { ...a, status: 'completed' } as const
const doneB = { ...b, status: 'completed' } as const
const v1: TeamProduct = { taskId: a.id, resource: file, version: 1 }
const v2: TeamProduct = { taskId: b.id, resource: file, version: 2, previousWriterTaskId: a.id }
const fromA = task('from-A', [{ ...file, producer: a.id }])
const first = task('first', [{ ...file, version: 1 }])
const second = task('second', [{ ...file, version: 2 }])

function graph(tasks: TeamTaskSnapshot[], products: TeamProduct[] = []) {
  return new TaskResourceGraph({ tasks, products }, 5)
}

describe('versioned resource dependencies', () => {
  it('runs both readers of A together before B can replace their input, then releases the v2 reader', () => {
    const readers = [fromA, first, second]
    const initial = graph([a, b, ...readers])
    expect(initial.index.eligible).toEqual([a])
    expect(initial.index.unmet(fromA.id)).toEqual([a.id])
    const writing = graph([{ ...a, status: 'in_progress' }, b, ...readers], [v1])
    expect(writing.index.eligible).toEqual([])
    expect(writing.inspect({ taskId: fromA.id }).edges).toMatchObject([{ from: a.id, to: fromA.id, reason: 'hold' }])

    const tasks = [doneA, b, ...readers]
    const released = graph(tasks, [v1])
    expect(planDispatch(tasks, new Map(), 8, 50, released.index).selected).toEqual([fromA, first])
    expect(released.index.unmet(b.id)).toEqual([fromA.id, first.id])
    expect(released.index.unmet(second.id)).toEqual([b.id])
    expect(released.index.versionIssues(second.id)).toEqual([])
    const oneLeft = graph([doneA, b, { ...fromA, status: 'completed' }, { ...first, status: 'in_progress' }, second], [v1])
    expect(oneLeft.index.unmet(b.id)).toEqual([first.id])
    expect(graph([doneA, b, second], [v1]).index.eligible).toEqual([b])
    expect(graph([doneA, doneB, second], [v2, v1]).index.eligible).toEqual([second])
  })

  it('blocks earlier versions and named producers after replacement even when no writers remain', () => {
    const stale = graph([doneA, doneB, fromA, first, second], [v2, v1])
    expect(stale.summary).toMatchObject({ ready: 1, resourceBlocked: 2, cycles: 0 })
    for (const reader of [fromA, first]) {
      expect(stale.inspect({ taskId: reader.id }).tasks).toMatchObject([{
        id: reader.id, ready: false, blockers: 1,
        versionIssues: [{ resource: 'path:src/data.json', version: 2, lastWriterTaskId: b.id, reason: 'superseded' }],
      }])
    }
    expect(stale.index.eligible).toEqual([second])
  })

  it('treats deletion as a new version with no readable product', () => {
    const fromB = task('from-B', [{ ...file, producer: b.id }])
    const deleted = graph([doneA, doneB, fromB, second], [v1, { ...v2, deleted: true }])
    expect(deleted.index.eligible).toEqual([])
    for (const reader of [fromB, second]) {
      expect(deleted.index.versionIssues(reader.id)).toEqual([{
        resource: 'path:src/data.json', version: 2, lastWriterTaskId: b.id, reason: 'deleted',
      }])
    }
  })

  it.each(['completed', 'deleted'] as const)('requires an observed output when A is %s without writing', (status) => {
    const missing = graph([{ ...a, status }, fromA, first])
    expect(missing.index.eligible).toEqual([])
    for (const reader of [fromA, first]) {
      expect(missing.index.versionIssues(reader.id)).toEqual([{ resource: 'path:src/data.json', version: 0, reason: 'missing' }])
    }
    const otherWriter = graph([{ ...a, status }, b, fromA])
    expect(otherWriter.index.eligible).toEqual([b])
    expect(otherWriter.index.versionIssues(fromA.id)).toMatchObject([{ reason: 'missing' }])
  })

  it.each([{ producer: a.id }, { version: 1 }])('keeps the input selector on an in-place rewrite using %j', (selector) => {
    const rewrite = task('rewrite', [{ ...file, ...selector }], [file])
    const planned = graph([rewrite, a])
    expect(planned.index.unmet(rewrite.id)).toEqual([a.id])
    expect(planned.index.eligible).toEqual([a])
    const published = graph([rewrite, doneA, first], [v1])
    expect(published.index.eligible).toEqual([first])
    expect(published.index.unmet(rewrite.id)).toEqual([first.id])
    expect(graph([rewrite, doneA], [v1]).index.eligible).toEqual([rewrite])
  })

  it('reorders in-place rewrites after each publication when the last writer was planned first', () => {
    const rewrite = { ...b, reads: [{ ...file, version: 1 }] }
    const third = task('third', [{ ...file, version: 2 }], [file])
    const final = task('final', [{ ...file, version: 3 }])
    expect(graph([final, third, second, rewrite, a]).index.eligible).toEqual([a])
    expect(graph([final, third, second, rewrite, doneA], [v1]).index.eligible).toEqual([rewrite])
    const completed = { ...rewrite, status: 'completed' } as const
    expect(graph([final, third, second, completed, doneA], [v1, v2]).index.eligible).toEqual([second])
    expect(graph([final, third, completed, doneA], [v1, v2]).index.eligible).toEqual([third])
    const v3 = { taskId: third.id, resource: file, version: 3, previousWriterTaskId: b.id }
    expect(graph([final, { ...third, status: 'completed' }, completed, doneA], [v1, v2, v3]).index.eligible).toEqual([final])
  })

  it.each([{ producer: a.id }, { version: 1 }])('detects a cycle when the current writer adds an input from %j', (selector) => {
    const running = { ...b, status: 'in_progress' } as const
    const reads = [{ ...file, ...selector }]
    const tasks = [a, running]
    expect(graph(tasks).index.conflicts(running, { ...running, reads })).toMatchObject([{
      resource: 'path:src/data.json', taskId: a.id, access: 'write',
    }])
    const wait = { taskId: b.id, revision: b.revision, reads, writes: [file] }
    const pending = new TaskResourceGraph({ tasks, waits: [wait] }, 5)
    expect(pending.index.cycles()).toEqual([[a.id, b.id]])
  })

  it('retains a consumed v1 input across unrelated edits after the same task publishes v2', () => {
    const input = { ...file, version: 1 }
    const running: TeamTaskSnapshot = { ...b, status: 'in_progress', reads: [input] }
    const index = graph([doneA, running], [v1, v2]).index
    const extra = { ...file, path: 'config.json' }
    expect(index.missingProducts({ ...running, reads: [input, extra] }, running)).toEqual([])
    expect(index.missingProducts({ ...running, reads: [{ ...file, version: 0 }, extra] }, running)).toMatchObject([
      { resource: 'path:src/data.json', version: 2, reason: 'superseded' },
    ])
  })

  it('matches directory grants to a nested file but requires an actual write to that file', () => {
    const broad = { ...a, writes: [dir], writeScopes: [dir.path] }
    const sibling: TeamResource = { ...file, path: 'src/other.json' }
    const outside = task('outside', [], [{ ...file, path: 'src2/data.json' }])
    const planned = graph([broad, fromA, outside])
    expect(planned.index.eligible).toEqual([broad, outside])
    expect(planned.inspect({ resource: file }).edges).toMatchObject([{
      from: a.id, to: fromA.id, resource: 'path:src/data.json', reason: 'produce',
    }])
    const done = { ...broad, status: 'completed' } as const
    const otherOutput = { ...v1, resource: sibling }
    expect(graph([done, fromA], [otherOutput]).index.versionIssues(fromA.id)).toMatchObject([{ reason: 'missing' }])
    expect(graph([done, fromA], [otherOutput, v1]).index.eligible).toEqual([fromA])
  })

  it('previews moving a reader ahead of B without changing the current plan or published versions', () => {
    const latest = { ...fromA, reads: [file] }
    const original = graph([doneA, b, latest], [v1])
    expect(original.preview(new Map([[latest.id, fromA]]))).toMatchObject({
      applied: false, gainedReady: [fromA.id], lostReady: [b.id], cyclicTasks: [],
    })
    expect(original.index.eligible).toEqual([b])
    expect(original.index.unmet(latest.id)).toEqual([b.id])
    expect(original.index.products.head(file)).toEqual(v1)
  })

  it('keeps a suspended edit blocked if its producer drops the output before writing it', () => {
    const worker = { ...task('worker', []), status: 'in_progress' } as const
    const waits = [{
      taskId: worker.id, revision: worker.revision, suspended: true as const,
      reads: [{ ...file, producer: a.id }], writes: [],
    }]
    const current = new TaskResourceGraph({ tasks: [a, worker], waits }, 5)
    expect(current.index.unmet(worker.id)).toEqual([a.id])
    const dropped = { ...a, writes: [], writeScopes: [] }
    expect(current.preview(new Map([[a.id, dropped]])).retryableEdits).toEqual([])
    const next = new TaskResourceGraph({ tasks: [dropped, worker], waits }, 5)
    expect(next.index.versionIssues(worker.id)).toEqual([{ resource: 'path:src/data.json', version: 0, reason: 'missing' }])
    const published = new TaskResourceGraph({ tasks: [a, worker], waits, products: [v1] }, 5)
    expect(published.preview(new Map([[a.id, dropped]])).retryableEdits).toEqual([worker.id])
  })

  it.each([{ producer: a.id }, { version: 1 }])('protects %j until a suspended reader can resume', (selector) => {
    const reader = { ...task('waiting', []), status: 'in_progress' } as const
    const other = { ...task('other', []), status: 'in_progress' } as const
    const wait = {
      taskId: reader.id, revision: reader.revision, suspended: true as const,
      reads: [{ ...file, ...selector }], writes: [],
    }
    const { index } = new TaskResourceGraph({ tasks: [doneA, reader, other, b], waits: [wait], products: [v1] }, 5)
    expect(index.blockerCount(reader.id)).toBe(0)
    expect(index.unmet(b.id)).toEqual([reader.id])
    expect(index.conflicts(other, { ...other, writes: [dir] })).toMatchObject([{ taskId: reader.id, access: 'read' }])
    expect(index.conflicts(other, { ...other, reads: [{ ...file, ...selector }] })).toEqual([])
    expect(index.conflicts(other, { ...other, reads: [file] })).toMatchObject([{ taskId: b.id, access: 'write' }])
  })

  it('distinguishes an exact file product from a directory declared at the same path', () => {
    const alias = { ...file, type: 'directory' } as const
    const wrongType = task('wrong-type', [{ ...alias, producer: a.id }])
    const index = graph([doneA, wrongType], [v1]).index
    expect(index.versionIssues(wrongType.id)).toMatchObject([{ reason: 'missing' }])
    expect(index.missingProducts(wrongType, fromA)).toMatchObject([{ reason: 'missing' }])
  })
})
