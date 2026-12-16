/** Team resource arbitration and upgrade cycles. */
import { describe, expect, it } from 'vitest'
import { TeamTaskId } from '../src/types.ts'
import type { TeamResource, TeamTaskSnapshot } from '../src/types.ts'
import { waitCycle } from '../src/resources.ts'
import { pickTask } from '../src/scheduler.ts'

const file: TeamResource = { kind: 'path', type: 'file', path: 'src/index.ts' }
function task(name: string, write = false): TeamTaskSnapshot {
  return {
    id: TeamTaskId(name), subject: name, description: name, status: 'in_progress', revision: 2, blockedBy: [],
    reads: write ? [] : [file], writes: write ? [file] : [], writeScopes: write ? [file.path] : [],
  }
}

describe('Team resource arbitration', () => {
  it('prefers two shared readers over an exclusive writer until its bypass limit', () => {
    const writer = task('writer', true)
    const first = task('first')
    const second = task('second')
    const age = new Map<TeamTaskId, number>()
    expect(pickTask([writer, first, second], age, 1)).toBe(first)
    expect(pickTask([writer, second], age, 1)).toBe(writer)
  })

  it('identifies the participants when two readers both request exclusive access', () => {
    const tasks = [task('first'), task('second')]
    const waits = tasks.map(item => ({ taskId: item.id, revision: item.revision, reads: [], writes: [file] }))
    expect(waitCycle(waits[0]!, waits.slice(0, 1), tasks)).toEqual([])
    expect(waitCycle(waits[0]!, waits, tasks)).toEqual(tasks)
    expect(waitCycle(waits[0]!, waits, tasks.slice(0, 1))).toEqual([])
  })
})
