/** Exercise the live Lead queue without an Agent, journal or provider. */
import { expect, it, vi } from 'vitest'
import { TeamLeadPolicies } from '../src/lead/policies.ts'
import { LeadEventQueue } from '../src/lead/queue.ts'
import { TeamTaskId } from '../src/types.ts'

it('keeps separate root sequences while sharing strategies and skipping withdrawn decisions', () => {
  const changes = vi.fn()
  const policies = new TeamLeadPolicies(changes, vi.fn())
  const first = new LeadEventQueue(policies)
  const second = new LeadEventQueue(policies)
  const milestone = { kind: 'milestone_completed', milestone: 'build' } as const
  first.publish('phase', milestone)
  first.publish('cycle', { kind: 'resource_cycle', taskIds: [TeamTaskId('one'), TeamTaskId('two')] })
  first.publish('status', { kind: 'schedule_blocked', reason: 'missing owner' })
  first.publish('phase', { ...milestone, milestone: 'verified build' })
  first.withdraw('cycle')
  second.publish('phase', milestone)
  const remove = policies.registerStrategy('milestone_completed', {
    decide: ({ milestone }) => ({ action: 'Inspect ' + milestone, tools: ['team_graph'] }),
  })
  expect(first.take()).toMatchObject({
    event: { sequence: 1, milestone: 'verified build' }, strategy: { action: 'Inspect verified build' },
  })
  expect(second.take()).toMatchObject({ event: { sequence: 1 }, strategy: { action: 'Inspect build' } })
  expect(second.take()).toBeUndefined()
  expect(first.take()?.event).toMatchObject({ sequence: 3, kind: 'schedule_blocked' })
  remove()
  expect(changes).not.toHaveBeenCalled()
})

it('holds back later events on a failing strategy and restores the default after disposal', () => {
  const policies = new TeamLeadPolicies(vi.fn(), vi.fn())
  const queue = new LeadEventQueue(policies)
  queue.publish('failed', { kind: 'task_failed', taskId: TeamTaskId('work') })
  queue.publish('blocked', { kind: 'schedule_blocked', reason: 'failed task' })
  const broken = { decide() { throw new Error('cannot choose an action') } }
  const remove = policies.registerStrategy('task_failed', broken)
  expect(() => policies.registerStrategy('task_failed', broken)).toThrow('already registered')
  expect(() => queue.take()).toThrow('Lead strategy failed')
  remove()
  expect(queue.take()?.event).toMatchObject({ kind: 'task_failed', sequence: 1 })
  expect(queue.take()?.event).toMatchObject({ kind: 'schedule_blocked', sequence: 2 })
})
