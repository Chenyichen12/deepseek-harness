/** Dispatch decisions on a changing task and resource graph. */

import { describe, expect, it } from 'vitest'
import { pickTasks, planDispatch } from '../src/graph/dispatch.ts'
import { access, conflicts, overlaps, ResourceIndex } from '../src/resources.ts'
import { TeamTaskId, type TeamResource, type TeamTaskSnapshot } from '../src/types.ts'

function file(path: string): TeamResource {
  return { kind: 'path', type: 'file', path }
}

function pending(name: string, reads: TeamResource[], writes: TeamResource[]): TeamTaskSnapshot {
  return {
    id: TeamTaskId(name), revision: 1, subject: name, description: name, status: 'pending',
    blockedBy: [], reads, writes, writeScopes: writes.map(target => target.path),
  }
}

const source: TeamResource = { kind: 'path', type: 'directory', path: 'src' }
const input = file('src/input.ts')
const unrelated = pending('independent', [], [file('other.ts')])
const producer = pending('producer', [], [input])
const consumers = ['a', 'b'].map(name => pending(name, [input], []))

describe('Team graph dispatch', () => {
  it('prioritizes an output with two waiting consumers and replans from the committed revision', () => {
    const tasks = [unrelated, ...consumers, producer]
    const age = new Map([[unrelated.id, 1]])
    const first = planDispatch(tasks, age, 2, 1)
    expect(first).toEqual({ selected: [producer], deferredWriters: [unrelated.id] })
    expect(age.get(unrelated.id)).toBe(1)
    const done = { ...producer, revision: 2, status: 'completed' } as const
    expect(planDispatch([unrelated, ...consumers, done], age, 2, 3).selected).toEqual([unrelated, ...consumers])
    const moved = pending('producer', [], [file('src/other.ts')])
    expect(planDispatch([unrelated, ...consumers, moved], age, 2, 4).selected).toEqual([unrelated, ...consumers, moved])
  })

  it('honors bypass priority without aging blocked writers or consuming age in a preview', () => {
    const holder = { ...pending('holder', [], [source]), status: 'dispatching' } as const
    const age = new Map([[unrelated.id, 2]])
    const tasks = [producer, ...consumers, unrelated]
    expect(planDispatch(tasks, age, 2, 0)).toEqual({ selected: [], deferredWriters: [] })
    expect(planDispatch(tasks, age, 2, 1)).toEqual({ selected: [unrelated], deferredWriters: [producer.id] })
    expect(planDispatch([holder, ...tasks], age, 2, 4)).toEqual({ selected: [unrelated], deferredWriters: [] })
    expect([...age]).toEqual([[unrelated.id, 2]])
  })

  it('matches direct scope scans after each insertion, including file prefixes and multiple declarations', () => {
    const scopes = [file('src'), source, input, file('src/input.ts/sub'), file('src2/input.ts')]
    const tasks = [
      ...scopes.flatMap((target, index) => [
        pending(`read-${index}`, [target], []),
        pending(`write-${index}`, [], [target]),
      ]),
      pending('mixed', [source], [input, file('src/nested.ts')]),
      pending('broad', [], [source, input, file('src/nested.ts')]),
    ]
    const index = new ResourceIndex([])
    const indexed: TeamTaskSnapshot[] = []
    for (const task of tasks) {
      index.add(task)
      indexed.push(task)
      for (const scope of scopes) {
        expect(index.overlapping(scope, 'read')).toEqual(indexed.filter(t => access(t).reads.some(r => overlaps(r, scope))))
        expect(index.overlapping(scope, 'write')).toEqual(indexed.filter(t => access(t).writes.some(r => overlaps(r, scope))))
      }
      for (const candidate of tasks) {
        const clashes = conflicts(candidate, indexed)
        expect(index.hasConflict(candidate)).toBe(clashes.length > 0)
        expect(index.conflicts(candidate)).toEqual(clashes)
      }
    }
  })

  it('fills slots or exhausts compatible candidates for every subset of mixed scopes', () => {
    const pool = [producer, unrelated, ...consumers, pending('broad', [], [source]), pending('mixed', [source], [input])]
    for (let mask = 1; mask < 2 ** pool.length; mask++) {
      const candidates = pool.filter((_, index) => mask & (1 << index))
      for (const slots of [1, 2, pool.length]) {
        const chosen = pickTasks(candidates, new Map(), 2, slots)
        expect(chosen.length).toBeLessThanOrEqual(slots)
        for (const task of chosen) expect(conflicts(task, chosen)).toEqual([])
        if (chosen.length === slots) continue
        for (const task of candidates) {
          if (!chosen.includes(task)) expect(conflicts(task, chosen).length).toBeGreaterThan(0)
        }
      }
    }
  })
})
