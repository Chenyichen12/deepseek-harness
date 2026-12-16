/** Team resource arbitration and upgrade cycles. */
import { describe, expect, it } from 'vitest'
import { TeamId, TeamTaskId } from '../src/types.ts'
import type { TeamResource, TeamTaskSnapshot } from '../src/types.ts'
import { diagnose } from '../src/diagnostics.ts'
import { DependencyIndex } from '../src/graph/dependencies.ts'
import { conflicts, ResourceIndex } from '../src/resources.ts'
import { pickTasks } from '../src/graph/dispatch.ts'

const file: TeamResource = { kind: 'path', type: 'file', path: 'src/index.ts' }
function task(name: string, write = false): TeamTaskSnapshot {
  return {
    id: TeamTaskId(name), subject: name, description: name, status: 'in_progress', revision: 2, blockedBy: [],
    reads: write ? [] : [file], writes: write ? [file] : [], writeScopes: write ? [file.path] : [],
  }
}

describe('Team resource arbitration', () => {
  it('matches the scan across parent, sibling, mixed-access and file-prefix scopes in board order', () => {
    const directory: TeamResource = { kind: 'path', type: 'directory', path: 'src' }
    const sibling: TeamResource = { ...file, path: 'src2/index.ts' }
    const mixed = [
      task('read'), task('write', true),
      { ...task('container'), reads: [directory] },
      { ...task('sibling'), reads: [sibling] },
      { ...task('prefix'), writes: [{ ...file, path: 'src' }] },
      { ...task('nested'), reads: [directory, sibling], writes: [file] },
      { ...task('multi'), writes: [sibling, file, directory] },
    ]
    const index = new ResourceIndex(mixed)
    for (const item of mixed) expect(index.conflicts(item)).toEqual(conflicts(item, mixed))
  })

  it('indexes dependency readiness separately from outstanding write intent', () => {
    const finished = { ...task('done', true), status: 'completed' } as const
    const broad = { ...task('broad', true), writes: [{ ...file, type: 'directory', path: 'src' } as const] }
    const pending: TeamTaskSnapshot = { ...task('waiting', true), status: 'pending', blockedBy: [broad.id] }
    const tasks: TeamTaskSnapshot[] = [
      finished, broad, pending, { ...task('ready'), status: 'pending', blockedBy: [finished.id] },
    ]
    const state = { id: TeamId('root'), tasks, nextTaskNumber: 5 }
    expect(new DependencyIndex(tasks).eligible).toEqual([])
    expect(diagnose(state, 1, 2)).toMatchObject({
      ready: 0, dependencyBlocked: 1, resourceBlocked: 1, hotspots: [{ resource: 'path:src', writers: [broad.id, pending.id] }],
    })
  })

  it('prefers two shared readers over an exclusive writer until its bypass limit', () => {
    const writer = task('writer', true)
    const first = task('first')
    const second = task('second')
    const age = new Map<TeamTaskId, number>()
    expect(pickTasks([writer, first, second], age, 1, 3)).toEqual([first, second])
    expect(pickTasks([writer, second], age, 1, 2)).toEqual([writer])
  })

  it('caps the batch at the available slots and admits independent writes alongside readers', () => {
    const independent = { ...task('other', true), writes: [{ ...file, path: 'other.ts' }] }
    const reader = task('reader')
    const age = new Map<TeamTaskId, number>()
    expect(pickTasks([independent, reader], age, 2, 0)).toEqual([])
    expect(pickTasks([independent, reader], age, 2, 1)).toEqual([independent])
    expect(pickTasks([independent, reader], age, 2, 2)).toEqual([independent, reader])
  })

  it('identifies the participants when two readers both request exclusive access', () => {
    const tasks = [task('first'), task('second')]
    const waits = tasks.map(item => ({ taskId: item.id, revision: item.revision, reads: [], writes: [file] }))
    expect(new DependencyIndex(tasks, waits.slice(0, 1)).cycles()).toEqual([])
    expect(new DependencyIndex(tasks, waits).cycles()).toEqual([tasks.map(t => t.id)])
    expect(new DependencyIndex(tasks.slice(0, 1), waits).cycles()).toEqual([])
  })
})
