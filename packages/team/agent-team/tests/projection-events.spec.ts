import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, type SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import type { SessionEvent, SessionEventMap, SessionEventType, SessionHeader } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { teamProjectionDefinition, teamProjectionView } from '../src/projection.ts'
import type { TeamProjectionState, TeamState } from '../src/projection.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createLiveSession, MemorySessionDataService, restoreCheckpoint } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { DecodedSessionLog } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { TeamId, TeamMessageId, TeamResourceWrite, TeamTaskId } from '../src/types.ts'
import type { TeamMemberSnapshot, TeamMessageSnapshot, TeamTaskSnapshot } from '../src/types.ts'

const ROOT = brandString<SessionId>('team-root')
const TEAM = brandString<TeamId>(ROOT)
const CHILD = brandString<SessionId>('child-a')
const ROOT_HEADER: SessionHeader = { version: SESSION_FORMAT_VERSION, id: ROOT, createdAt: 0, isSeeded: false }

/** A complete decoded log for a checkpoint replay, under the root header unless a fork header is given. */
function restoreLog(
  events: readonly SessionEvent[],
  header: SessionHeader = ROOT_HEADER,
  inheritedEventCount = SessionLogOffset(0),
): DecodedSessionLog {
  return { header, events, inheritedEventCount, eventState: 'detached' }
}

/** A test context whose Memory provider and projection registry serve the team unit for checkpoint replays. */
async function replayContext(): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.sessionProjections.register(teamProjectionDefinition)
  return ctx
}

function event<T extends Extract<SessionEventType, `team/${string}`>>(type: T, data: SessionEventMap[T], seq: SessionSeq): SessionEvent<T> {
  return { type, data, seq, time: seq } as unknown as SessionEvent<T>
}

function project(rootId: SessionId, events: readonly SessionEvent[], inherited = 0): TeamProjectionState {
  let state = teamProjectionDefinition.init({
    version: SESSION_FORMAT_VERSION,
    id: rootId,
    createdAt: 0,
    isSeeded: inherited > 0,
  }, SessionLogOffset(inherited))
  for (const event of events) state = teamProjectionDefinition.apply(state, event)
  return state
}

it('rebuilds graph order from task and request records including current reads after checkpoint recovery', async () => {
  const ctx = await replayContext()
  const file = { kind: 'path', path: 'output.txt', type: 'file' } as const
  const worker = task({ ownerId: CHILD, status: 'in_progress', reads: [file] })
  const writer = task({ id: brandString<TeamTaskId>('task-2'), writes: [file], writeScopes: [file.path] })
  const current = { ...file, version: 'current' } as const
  const records = [
    event('team/task', { version: 3, teamId: TEAM, task: worker }, SessionSeq(0)),
    event('team/task', { version: 3, teamId: TEAM, task: writer }, SessionSeq(1)),
    event('team/resource-wait', { teamId: TEAM, request: {
      taskId: worker.id, revision: 1, reads: [current], writes: [],
    } }, SessionSeq(2)),
    event('team/task', { version: 3, teamId: TEAM, task: task({ revision: 2, reads: [current] }) }, SessionSeq(3)),
  ]
  const partial = restoreCheckpoint(ctx, {}, restoreLog(records.slice(0, 3)))
  const full = restoreCheckpoint(ctx, {}, restoreLog(records))
  expect(restoreCheckpoint(ctx, partial.checkpoint, restoreLog(records))).toEqual(full)
  expect(full.snapshot.values.agentTeam).toMatchObject({
    tasks: [{ reads: [current], ready: true }, { resourceBlockedBy: [worker.id], ready: false }],
    resources: [{ resource: file, waitingReaders: [worker.id], waitingWriters: [writer.id] }],
  })
  expect(full.snapshot.values.agentTeam?.resources?.[0]?.resource).not.toHaveProperty('version')
  const old = restoreCheckpoint(ctx, {}, restoreLog(records.slice(0, 2))).checkpoint['agentTeam']!
  expect(restoreCheckpoint(ctx, { agentTeam: { ...old, ver: 9 } }, restoreLog(records))).toEqual(full)
})

it('restores the objective and access history without executing tasks', () => {
  const schedule = { status: 'running', running: 0, limit: 50, revision: 1 } as const
  const saved = project(ROOT, [
    event('team/schedule', { teamId: TEAM, schedule: { ...schedule, goal: 'Build' } }, SessionSeq(0)),
    event('team/task', { version: 3, teamId: TEAM, task: task() }, SessionSeq(1)),
    event('team/task', { version: 3, teamId: TEAM, task: task({ revision: 2, writeScopes: ['src'] }) }, SessionSeq(2)),
  ])
  const restored = teamProjectionDefinition.stateSchema.parse(saved)
  expect(teamProjectionDefinition.wire.viewSchema.parse(teamProjectionView(restored))).toMatchObject({
    schedule: { goal: 'Build' }, diagnostics: { available: 50, ready: 1 },
    activity: [{ seq: 0, status: 'running' }, { seq: 2, waiting: false, writes: ['path:src'] }],
  })
  expect(project(ROOT, [event('team/schedule', { teamId: TEAM, schedule }, SessionSeq(0))]).failure).toBeUndefined()
})

function teamState(projected: TeamProjectionState): TeamState {
  if (projected.failure !== undefined) throw new Error(projected.failure)
  return projected
}

function projectTeam(rootId: SessionId, events: readonly SessionEvent[]): TeamState {
  return teamState(project(rootId, events))
}

function member(overrides: Partial<TeamMemberSnapshot> = {}): TeamMemberSnapshot {
  return {
    id: CHILD,
    name: 'worker-a',
    description: 'worker',
    provider: 'spawn',
    context: 'fresh',
    phase: 'provisioning',
    ...overrides,
  }
}

function task(overrides: Partial<TeamTaskSnapshot> = {}): TeamTaskSnapshot {
  return {
    id: brandString<TeamTaskId>('task-1'),
    revision: 1,
    subject: 'subject',
    description: 'description',
    status: 'pending',
    blockedBy: [],
    writeScopes: [],
    ...overrides,
  }
}

describe('Team resource versions', () => {
  const directory = { kind: 'path', type: 'directory', path: 'src/data' } as const
  const file = { kind: 'path', type: 'file', path: 'src/data/out' } as const
  const sibling = { ...file, path: 'src/data/second' }
  const writer = task({ ownerId: CHILD, status: 'in_progress', writes: [directory], writeScopes: [directory.path] })
  const second = task({
    id: brandString<TeamTaskId>('task-2'), ownerId: ROOT, status: 'in_progress', writes: [file], writeScopes: [file.path],
  })
  const assign = (task: TeamTaskSnapshot, seq: number) =>
    event('team/task', { version: 3, teamId: TEAM, task }, SessionSeq(seq))
  const commit = (seq: number, taskId: TeamTaskId, ...writes: TeamResourceWrite[]) =>
    event('team/resource-write', { teamId: TEAM, taskId, writes }, SessionSeq(seq))
  const initial = assign(writer, 0)
  const first = commit(1, writer.id,
    { resource: file, version: 1 }, { resource: file, version: 2, deleted: true }, { resource: sibling, version: 1 })

  it('replays successive writers, deletions and directory versions across current and obsolete checkpoints', async () => {
    const ctx = await replayContext()
    const records = [
      initial, first,
      assign({ ...writer, status: 'completed', revision: 2, writes: [], writeScopes: [] }, 2),
      assign(second, 3), commit(4, second.id, { resource: file, version: 3 }),
    ]
    const prefix = restoreCheckpoint(ctx, {}, restoreLog(records.slice(0, 2)))
    const full = restoreCheckpoint(ctx, {}, restoreLog(records))
    expect(restoreCheckpoint(ctx, prefix.checkpoint, restoreLog(records))).toEqual(full)
    const obsolete = { agentTeam: { ver: 10, seq: SessionSeq(1), val: project(ROOT, [initial]) } }
    expect(restoreCheckpoint(ctx, obsolete, restoreLog(records))).toEqual(full)
    const invalid = { agentTeam: { ...prefix.checkpoint['agentTeam']!, val: {
      ...project(ROOT, [initial]), products: [{ taskId: writer.id, resource: directory, version: 1, deleted: true }],
    } } }
    expect(restoreCheckpoint(ctx, invalid, restoreLog(records))).toEqual(full)
    const state = teamProjectionDefinition.stateSchema.parse(full.checkpoint['agentTeam']!.val)
    expect(state.failure).toBeUndefined()
    expect(state.products).toHaveLength(7)
    expect(state.products).toEqual(expect.arrayContaining([
      { taskId: writer.id, resource: file, version: 2, previousWriterTaskId: writer.id, deleted: true },
      { taskId: writer.id, resource: sibling, version: 1 },
      { taskId: writer.id, resource: directory, version: 3, previousWriterTaskId: writer.id },
      { taskId: second.id, resource: file, version: 3, previousWriterTaskId: writer.id },
      { taskId: second.id, resource: directory, version: 4, previousWriterTaskId: writer.id },
      { taskId: second.id, resource: { ...directory, path: 'src' }, version: 4, previousWriterTaskId: writer.id },
    ]))
    const view = full.snapshot.values.agentTeam
    expect(view?.resources?.find(row => row.resource.path === file.path)).toMatchObject({
      version: 3, lastWriterTaskId: second.id, previousWriterTaskId: writer.id,
    })
    expect(view?.resources?.find(row => row.resource.path === file.path)).not.toHaveProperty('deleted')
    expect(view?.tasks[1]?.revision).toBe(1)
  })

  it('reports unavailable inputs from released products without treating deletion as a readable version', () => {
    const released = project(ROOT, [initial, first, assign({
      ...writer, status: 'completed', revision: 2, writes: [], writeScopes: [],
    }, 2)])
    expect(teamProjectionView(released).resources?.find(row => row.resource.path === file.path)).toMatchObject({
      version: 2, deleted: true, lastWriterTaskId: writer.id, writers: [],
    })
    const consumer = task({ id: second.id, reads: [{ ...file, producer: writer.id }, { ...sibling, version: 0 }] })
    const current = teamProjectionDefinition.apply(released, assign(consumer, 3))
    const view = teamProjectionDefinition.wire.viewSchema.parse(teamProjectionView(current))
    expect(view.tasks[1]).toMatchObject({
      ready: false, versionIssues: [
        { resource: 'path:src/data/out', version: 2, reason: 'deleted', lastWriterTaskId: writer.id },
        { resource: 'path:src/data/second', version: 1, reason: 'superseded', lastWriterTaskId: writer.id },
      ],
    })
  })

  it('publishes a fresh view after each write while preserving earlier views and task revisions', () => {
    const before = project(ROOT, [initial])
    const original = teamProjectionView(before)
    const after = teamProjectionDefinition.apply(before, first)
    const view = teamProjectionView(after)
    expect(view).not.toBe(original)
    expect(teamProjectionView(after)).toBe(view)
    expect(original.tasks[0]?.products).toBeUndefined()
    expect(view.tasks[0]?.products).toContainEqual({ resource: file, version: 2, deleted: true })
    expect(view.tasks[0]?.revision).toBe(1)
    expect(before.products).toBeUndefined()
    expect(teamProjectionDefinition.wire.viewSchema.parse(view)).toEqual(view)
    expect(teamProjectionDefinition.apply(before, event('team/resource-write', {
      teamId: brandString<TeamId>('other'), taskId: writer.id, writes: [],
    }, SessionSeq(1)))).toBe(before)
  })

  it.each([writer.id, second.id])('rejects a self or absent producer %s on the task and its suspended edit', (producer) => {
    const reads = [{ ...file, producer }]
    expect(project(ROOT, [assign({ ...writer, reads }, 0)]).failure).toMatch(/own output|Unknown output producer/)
    const request = { taskId: writer.id, revision: 1, reads, writes: [], suspended: true as const }
    expect(project(ROOT, [initial, event('team/resource-wait', { teamId: TEAM, request }, SessionSeq(1))]).failure)
      .toMatch(/own output|Unknown output producer/)
  })

  it('restores suspended requests with numeric and producer reads and rejects writes during the wait', () => {
    const waiting = project(ROOT, [
      assign({ ...writer, reads: [{ ...file, version: 0 }] }, 0),
      assign({ ...second, status: 'pending', writes: [sibling], writeScopes: [sibling.path] }, 1),
      event('team/resource-wait', { teamId: TEAM, request: {
        taskId: writer.id, revision: 1, reads: [{ ...sibling, producer: second.id }], writes: [], suspended: true,
      } }, SessionSeq(2)),
    ])
    const restored = teamProjectionDefinition.stateSchema.parse(waiting)
    expect(restored.waits?.[0]).toMatchObject({ suspended: true, reads: [{ producer: second.id }] })
    const view = teamProjectionDefinition.wire.viewSchema.parse(teamProjectionView(restored))
    expect(view.tasks[0]).toMatchObject({
      suspended: true, reads: [{ version: 0 }], requestedAccess: { reads: [{ ...sibling, producer: second.id }], writes: [] },
    })
    const invalid = teamProjectionDefinition.apply(restored, commit(3, writer.id, { resource: file, version: 1 }))
    expect(invalid.failure).toMatch(/active Team task/)
    expect(invalid.products).toBeUndefined()
  })

  it.each([
    commit(2, writer.id, { resource: file, version: 4 }),
    commit(2, writer.id, { resource: file, version: 2 }),
    commit(2, writer.id, { resource: file, version: 3 }, { resource: sibling, version: 3 }),
    commit(2, writer.id, { resource: directory, version: 4 }),
    commit(2, writer.id, { resource: file, version: 0 }),
    commit(2, writer.id),
    commit(2, second.id, { resource: file, version: 3 }),
  ])('retains the last valid products after a rejected batch %#', (record) => {
    const before = project(ROOT, [initial, first])
    const after = teamProjectionDefinition.apply(before, record)
    expect(after.failure).toBeDefined()
    expect(after.products).toBe(before.products)
    expect(teamProjectionView(after).tasks).toEqual(teamProjectionView(before).tasks)
  })

  it('requires an active writer and version one for a new file', () => {
    expect(project(ROOT, [initial, commit(1, writer.id, { resource: file, version: 2 })]).failure).toMatch(/contiguous/)
    expect(project(ROOT, [assign({ ...writer, status: 'dispatching' }, 0), first]).failure).toMatch(/active Team task/)
  })

  it('replays observed output independently of the task’s declared inputs and outputs', () => {
    const state = project(ROOT, [assign({ ...writer, writes: [], writeScopes: [], reads: [directory] }, 0), first])
    expect(state.failure).toBeUndefined()
    const view = teamProjectionView(state)
    expect(view.tasks[0]).toMatchObject({ revision: 1, reads: [directory], writes: [] })
    expect(view.tasks[0]?.products).toContainEqual({ resource: file, version: 2, deleted: true })
  })

  it.each([
    [file, { ...file, version: 'current' as const }],
    [{ ...file, producer: writer.id }, { ...file, producer: second.id }],
    [{ ...file, version: 0, producer: writer.id }],
    [{ ...file, version: -1 }],
    [{ ...file, version: 0.5 }],
    [{ ...file, version: Number.MAX_SAFE_INTEGER + 1 }],
  ].map(reads => ({ reads })))('rejects invalid selectors on the first declaration and on deferred requests %#', ({ reads }) => {
    const invalid = project(ROOT, [assign(task({ reads }), 0)])
    const view = teamProjectionView(invalid)
    expect(view.failure).toContain('invalid')
    expect(view.tasks).toEqual([])
    const waiting = project(ROOT, [initial, event('team/resource-wait', { teamId: TEAM, request: {
      taskId: writer.id, revision: 1, reads, writes: [],
    } }, SessionSeq(1))])
    expect(waiting.failure).toContain('invalid')
    expect(waiting.waits).toBeUndefined()
  })
})

/** One parent catalog fact for a continuable child. */
function catalog(childId: string, seq: number, description = `${childId} task`): SessionEvent<'subagent/catalog'> {
  return {
    type: 'subagent/catalog',
    seq: SessionSeq(seq),
    time: seq,
    data: { version: 0, childId: brandString<SessionId>(childId), childCreatedAt: seq, mode: 'continuable', label: description },
  }
}

function message(overrides: Partial<TeamMessageSnapshot> = {}): TeamMessageSnapshot {
  return {
    id: brandString<TeamMessageId>('message-1'),
    senderId: ROOT,
    senderName: 'lead',
    targetId: CHILD,
    content: [{ type: 'text', text: 'hello' }],
    ...overrides,
  }
}

describe('Agent Teams projection events', () => {
  it('keeps mode and tasks together through explicit selections and legacy task events', () => {
    const initial = project(ROOT, [])
    expect(teamProjectionView(initial)).toEqual({ enabled: false, tasks: [] })
    const legacy = teamProjectionDefinition.apply(initial, event('team/task', {
      version: 2, teamId: TEAM, task: task(),
    }, SessionSeq(0)))
    expect(teamProjectionView(legacy).enabled).toBe(true)
    const off = teamProjectionDefinition.apply(legacy, event('team/mode', { enabled: false }, SessionSeq(1)))
    expect(off.tasks).toBe(legacy.tasks)
    expect(teamProjectionView(off)).toMatchObject({ enabled: false, tasks: [{ id: 'task-1' }] })
    const completed = teamProjectionDefinition.apply(off, event('team/task', {
      version: 2, teamId: TEAM, task: task({ revision: 2, status: 'completed', ownerId: CHILD, ownerName: 'reviewer/checker' }),
    }, SessionSeq(2)))
    expect(teamProjectionView(completed)).toMatchObject({ enabled: false, tasks: [{ status: 'completed' }] })
    const on = teamProjectionDefinition.apply(completed, event('team/mode', { enabled: true }, SessionSeq(3)))
    expect(on.tasks).toBe(completed.tasks)
    expect(teamProjectionView(on)).toMatchObject({ enabled: true, tasks: [{ status: 'completed' }] })
    expect(teamProjectionView(on)).toBe(teamProjectionView(on))
    const failed = teamProjectionDefinition.apply(on, JSON.parse('{"type":"team/mode","seq":4,"data":{"enabled":"yes"}}') as SessionEvent)
    expect(teamProjectionView(failed)).toMatchObject({ enabled: true, failure: 'persisted Agent Teams team/mode payload is invalid' })
    expect(failed.tasks).toBe(on.tasks)
    expect(() => teamProjectionDefinition.stateSchema.parse({ ...on, enabled: 'yes' })).toThrow()
  })

  it('starts a fork with Team disabled and applies only its own mode selection', () => {
    const inherited = event('team/mode', { enabled: true }, SessionSeq(0))
    const fork = project(brandString<SessionId>('fork'), [inherited], 1)
    expect(teamProjectionView(fork)).toEqual({ enabled: false, tasks: [] })
    const restored = teamProjectionDefinition.stateSchema.parse(JSON.parse(JSON.stringify(fork)))
    const enabled = teamProjectionDefinition.apply(restored, event('team/mode', { enabled: true }, SessionSeq(1)))
    expect(teamProjectionView(enabled).enabled).toBe(true)
  })

  it('rebuilds version-4 checkpoints with the saved mode and historical tasks', async () => {
    const ctx = await replayContext()
    const savedTask = event('team/task', { version: 2, teamId: TEAM, task: task() }, SessionSeq(0))
    const oldState = { ...project(ROOT, []), tasks: [task()], nextTaskNumber: 2 }
    for (const records of [[savedTask], [savedTask, event('team/mode', { enabled: false }, SessionSeq(1))]]) {
      const restored = restoreCheckpoint(
        ctx,
        { agentTeam: { ver: 4, seq: records.at(-1)!.seq, val: oldState } },
        restoreLog(records),
      )
      const state = teamProjectionDefinition.stateSchema.parse(restored.checkpoint['agentTeam']!.val)
      expect(teamProjectionView(state)).toMatchObject({ enabled: records.length === 1, tasks: [{ id: 'task-1' }] })
    }
  })

  it('rebuilds a version-5 fork checkpoint without inheriting its mode', async () => {
    const ctx = await replayContext()
    const forkId = brandString<SessionId>('fork')
    const records = [event('team/mode', { enabled: true }, SessionSeq(0))]
    const restored = restoreCheckpoint(
      ctx,
      { agentTeam: { ver: 5, seq: SessionSeq(0), val: {
        enabled: true, id: brandString<TeamId>(forkId), members: [], tasks: [], messages: [], delivered: [], nextTaskNumber: 1,
      } } },
      restoreLog(records, { version: SESSION_FORMAT_VERSION, id: forkId, createdAt: 0, isSeeded: true }, SessionLogOffset(1)),
    )
    const state = teamProjectionDefinition.stateSchema.parse(restored.checkpoint['agentTeam']!.val)
    expect(teamProjectionView(state)).toEqual({ enabled: false, tasks: [] })
  })

  it('restores a malformed mode record as a visible failure without aborting Session recovery', async () => {
    const ctx = await replayContext()
    const records = [
      event('team/mode', { enabled: true }, SessionSeq(0)),
      JSON.parse('{"type":"team/mode","seq":1,"time":1,"data":{"enabled":"yes"}}') as SessionEvent,
    ]
    const restored = restoreCheckpoint(ctx, {}, restoreLog(records))
    const state = teamProjectionDefinition.stateSchema.parse(restored.checkpoint['agentTeam']!.val)
    expect(teamProjectionView(state)).toEqual({ enabled: true, tasks: [], failure: 'persisted Agent Teams team/mode payload is invalid' })
    const disabled = teamProjectionDefinition.apply(state, event('team/mode', { enabled: false }, SessionSeq(2)))
    expect(teamProjectionView(disabled)).toMatchObject({ enabled: false, failure: state.failure })
    const invalidAgain = teamProjectionDefinition.apply(disabled, records[1]!)
    expect(invalidAgain.failure).toBe(state.failure)
  })

  it('allows disabling tools after a task-board failure without discarding its error', () => {
    const failed = project(ROOT, [
      event('team/task', { version: 2, teamId: TEAM, task: task() }, SessionSeq(0)),
      event('team/task', { version: 2, teamId: TEAM, task: task({ revision: 3 }) }, SessionSeq(1)),
    ])
    const off = teamProjectionDefinition.apply(failed, event('team/mode', { enabled: false }, SessionSeq(2)))
    expect(off.failure).toBe(failed.failure)
    expect(off.tasks).toBe(failed.tasks)
    expect(teamProjectionView(off).enabled).toBe(false)
    expect(teamProjectionView(off).failure).toContain('not contiguous')
  })

  it('enforces task revision continuity', () => {
    const first = event('team/task', { version: 2, teamId: TEAM, task: task() }, SessionSeq(0))
    expect(() => projectTeam(ROOT, [event('team/task', {
      version: 2,
      teamId: TEAM,
      task: task({ revision: 2 }),
    }, SessionSeq(0))])).toThrow(/begin at revision 1/)
    expect(() => projectTeam(ROOT, [first, event('team/task', {
      version: 2,
      teamId: TEAM,
      task: task({ revision: 3 }),
    }, SessionSeq(1))])).toThrow(/revision is not contiguous/)
  })

  it('rejects every invalid persisted task dependency relation', () => {
    const first = event('team/task', { version: 2, teamId: TEAM, task: task() }, SessionSeq(0))
    const second = event('team/task', {
      version: 2,
      teamId: TEAM,
      task: task({
        id: brandString<TeamTaskId>('task-2'),
        blockedBy: [brandString<TeamTaskId>('task-1')],
      }),
    }, SessionSeq(1))
    const invalid: Array<{ records: SessionEvent[]; message: RegExp }> = [
      {
        records: [event('team/task', {
          version: 2,
          teamId: TEAM,
          task: task({ blockedBy: [brandString<TeamTaskId>('missing')] }),
        }, SessionSeq(0))],
        message: /blocker task "missing" .* is missing or deleted/,
      },
      {
        records: [event('team/task', {
          version: 2,
          teamId: TEAM,
          task: task({ blockedBy: [brandString<TeamTaskId>('task-1')] }),
        }, SessionSeq(0))],
        message: /cannot block itself/,
      },
      {
        records: [first, event('team/task', {
          ...second.data,
          task: { ...second.data.task, blockedBy: [brandString<TeamTaskId>('task-1'), brandString<TeamTaskId>('task-1')] },
        }, SessionSeq(1))],
        message: /repeats blocker/,
      },
      {
        records: [first, second, event('team/task', {
          version: 2,
          teamId: TEAM,
          task: task({ revision: 2, blockedBy: [brandString<TeamTaskId>('task-2')] }),
        }, SessionSeq(2))],
        message: /dependency cycle/,
      },
      {
        records: [first, second, event('team/task', {
          version: 2,
          teamId: TEAM,
          task: task({ revision: 2, status: 'deleted' }),
        }, SessionSeq(2))],
        message: /blocker task "task-1" .* is missing or deleted/,
      },
    ]

    for (const { records, message: expected } of invalid) {
      expect(() => projectTeam(ROOT, records)).toThrow(expected)
    }
  })

  it('leaves numeric allocation unchanged for a branded nonstandard task id', () => {
    const state = projectTeam(ROOT, [event('team/task', {
      version: 2,
      teamId: TEAM,
      task: task({ id: brandString<TeamTaskId>('external-task') }),
    }, SessionSeq(0))])
    expect(state.nextTaskNumber).toBe(1)
  })

  it('rejects a persisted numeric task id outside the safe integer range', () => {
    expect(() => projectTeam(ROOT, [event('team/task', {
      version: 2,
      teamId: TEAM,
      task: task({ id: brandString<TeamTaskId>('task-9007199254740992') }),
    }, SessionSeq(0))])).toThrow(/persisted Agent Teams team\/task payload is invalid/)
  })

  it.each([
    { version: 2, teamId: TEAM, task: { ...task(), blockedBy: [42] } },
    { version: 2, teamId: 42, task: task() },
    { version: 2, teamId: TEAM, task: task(), unexpected: true },
  ])('rejects malformed task payloads: %j', (data) => {
    const record = JSON.parse(JSON.stringify({ type: 'team/task', seq: 0, time: 0, data })) as SessionEvent
    expect(() => projectTeam(ROOT, [record])).toThrow(/team\/task payload is invalid/)
  })

  it('ignores retired roster and mailbox payloads without retaining or rewriting them', () => {
    const state = project(ROOT, [event('team/task', { version: 2, teamId: TEAM, task: task() }, SessionSeq(0))])
    const view = teamProjectionView(state)
    for (const type of ['team/member', 'team/message/queued', 'team/message/delivered']) {
      for (const data of [null, { version: 1, teamId: TEAM }, { version: 2, teamId: TEAM }]) {
        const record = JSON.parse(JSON.stringify({ type, seq: 1, time: 1, data })) as SessionEvent
        const before = JSON.stringify(record)
        expect(teamProjectionDefinition.apply(state, record)).toBe(state)
        expect(teamProjectionView(state)).toBe(view)
        expect(JSON.stringify(record)).toBe(before)
      }
    }
    expect(Object.keys(teamProjectionDefinition.stateSchema.parse(state)).sort()).toEqual([
      'enabled', 'id', 'inheritedEventCount', 'nextTaskNumber', 'tasks',
    ])
  })

  it('rebuilds version-6 state and restores saved owner names through current checkpoint suffixes', async () => {
    const ctx = await replayContext()
    const records = [
      event('team/member', { version: 2, teamId: TEAM, member: member({ phase: 'active' }) }, SessionSeq(0)),
      event('team/message/delivered', { version: 2, teamId: TEAM, messageId: brandString<TeamMessageId>('message-1'), targetId: CHILD }, SessionSeq(1)),
      event('team/task', { version: 2, teamId: TEAM, task: task() }, SessionSeq(2)),
      event('team/mode', { enabled: false }, SessionSeq(3)),
      event('team/message/queued', { version: 2, teamId: TEAM, message: message() }, SessionSeq(4)),
      event('team/task', { version: 2, teamId: TEAM, task: task({ revision: 2, status: 'completed', ownerId: CHILD, ownerName: 'reviewer/checker' }) }, SessionSeq(5)),
    ]
    const oldState = {
      ...project(ROOT, []), members: [member()], messages: [message()], delivered: [],
      failure: 'teammate "worker-a" must begin provisioning',
    }
    const full = restoreCheckpoint(ctx, {}, restoreLog(records))
    const rebuilt = restoreCheckpoint(ctx, { agentTeam: { ver: 6, seq: SessionSeq(3), val: oldState } }, restoreLog(records))
    expect(rebuilt).toEqual(full)
    const prefix = restoreCheckpoint(ctx, {}, restoreLog(records.slice(0, 4)))
    // The prefix rows resume the fold: only the records after them apply.
    const suffix = restoreCheckpoint(ctx, prefix.checkpoint, restoreLog(records))
    expect(suffix).toEqual(full)
    const state = teamProjectionDefinition.stateSchema.parse(full.checkpoint['agentTeam']!.val)
    expect(state).toEqual({
      id: TEAM, inheritedEventCount: 0, enabled: false, nextTaskNumber: 2,
      tasks: [task({ revision: 2, status: 'completed', ownerId: CHILD, ownerName: 'reviewer/checker' })],
    })
    expect(full.checkpoint['agentTeam']!.ver).toBe(11)
    expect(teamProjectionView(state)).toMatchObject({ enabled: false, tasks: [{ status: 'completed' }] })
  })

  it('rebuilds version-7 checkpoints without owner names and applies named task suffixes', async () => {
    const ctx = await replayContext()
    const historicalTask = task({ ownerId: CHILD, status: 'in_progress' })
    const records = [
      event('team/mode', { enabled: true }, SessionSeq(0)),
      event('team/task', { version: 2, teamId: TEAM, task: historicalTask }, SessionSeq(1)),
      event('team/task', {
        version: 2, teamId: TEAM,
        task: task({ revision: 2, status: 'completed', ownerId: CHILD, ownerName: 'reviewer/checker' }),
      }, SessionSeq(2)),
    ]
    const checkpoint = { agentTeam: { ver: 7, seq: SessionSeq(1), val: {
      id: TEAM, inheritedEventCount: 0, enabled: true, nextTaskNumber: 2, tasks: [historicalTask],
    } } }
    // The row sits at the end of the historical prefix: its state is viewed as stored.
    const cached = restoreCheckpoint(ctx, checkpoint, restoreLog(records.slice(0, 2))).snapshot.values
    expect(cached.agentTeam).toMatchObject({ tasks: [{ ownerId: CHILD }] })
    expect(cached.agentTeam?.tasks[0]).not.toHaveProperty('ownerName')
    // The old row is discarded when rebuilding task details.
    const restored = restoreCheckpoint(ctx, checkpoint, restoreLog(records))
    const full = restoreCheckpoint(ctx, {}, restoreLog(records))
    expect(restored).toEqual(full)
    expect(restored.checkpoint['agentTeam']!.ver).toBe(11)
    expect(restored.snapshot.values.agentTeam).toMatchObject({ tasks: [{ ownerName: 'reviewer/checker' }] })
    const invalid = { agentTeam: { ...checkpoint.agentTeam, val: {
      ...checkpoint.agentTeam.val, tasks: [task({ ownerName: 'reviewer' })],
    } } }
    // A rejected row is discarded: the key refolds from init over the whole log, matching the full replay.
    expect(restoreCheckpoint(ctx, invalid, restoreLog(records))).toEqual(full)
  })

  it('records unsupported event versions without applying them', () => {
    const invalid = event('team/task', {
      version: 1 as 2,
      teamId: TEAM,
      task: task(),
    }, SessionSeq(0))
    const later = event('team/task', {
      version: 2,
      teamId: TEAM,
      task: task(),
    }, SessionSeq(1))
    const state = project(ROOT, [invalid, later])
    expect(state.failure).toMatch(/unsupported Agent Teams event version 1/)
    expect(state.tasks).toEqual([])
  })

  it('isolates unsupported inherited Team records from the current Team', () => {
    const inherited = event('team/task', {
      version: 1 as 2,
      teamId: brandString<TeamId>('ancestor'),
      task: task(),
    }, SessionSeq(0))
    const projected = project(ROOT, [inherited])
    expect(projected.failure).toBeUndefined()
    expect(teamState(projected).tasks).toEqual([])
  })

  it('ignores malformed current-version records inherited from another Team', () => {
    const inherited = event('team/task', {
      version: 2,
      teamId: brandString<TeamId>('ancestor'),
      task: task(),
    }, SessionSeq(0))
    Reflect.set(inherited.data.task, 'subject', 42)
    expect(projectTeam(ROOT, [inherited]).tasks).toEqual([])
  })

  it('leaves subagent catalog events to their owning projection', () => {
    const state = project(ROOT, [])
    const next = teamProjectionDefinition.apply(state, catalog('child', 0))
    expect(next).toBe(state)
    expect(teamProjectionView(next)).toEqual({ enabled: false, tasks: [] })
  })

  describe('copy-on-write state and client view', () => {
    const memberEvent = event('team/member', { version: 2, teamId: TEAM, member: member() }, SessionSeq(0))
    const taskEvent = event('team/task', { version: 2, teamId: TEAM, task: task() }, SessionSeq(1))
    const queuedEvent = event('team/message/queued', { version: 2, teamId: TEAM, message: message() }, SessionSeq(2))
    const deliveredEvent = event('team/message/delivered', {
      version: 2, teamId: TEAM, messageId: brandString<TeamMessageId>('message-1'), targetId: CHILD,
    }, SessionSeq(3))

    it('keeps unrelated events unchanged and replaces tasks without mutating prior state', () => {
      const initial = project(ROOT, [])
      expect(teamProjectionDefinition.apply(initial, catalog('child', 0))).toBe(initial)
      const withTask = teamProjectionDefinition.apply(initial, taskEvent)
      expect(withTask).not.toBe(initial)
      expect(withTask.tasks).not.toBe(initial.tasks)
      expect(initial.tasks).toEqual([])
      for (const record of [memberEvent, queuedEvent, deliveredEvent]) {
        expect(teamProjectionDefinition.apply(withTask, record)).toBe(withTask)
      }
    })

    it('enters failure through a new state that keeps the last valid collections', () => {
      const valid = project(ROOT, [memberEvent, taskEvent])
      const failed = teamProjectionDefinition.apply(valid, event('team/task', {
        version: 1 as 2, teamId: TEAM, task: task(),
      }, SessionSeq(2)))
      expect(failed).not.toBe(valid)
      expect(valid.failure).toBeUndefined()
      expect(failed.failure).toMatch(/unsupported Agent Teams event version 1/)
      expect(failed.tasks).toBe(valid.tasks)
      expect(teamProjectionDefinition.apply(failed, queuedEvent)).toBe(failed)
    })

    it('views non-deleted derived tasks and reuses the view across historical records', () => {
      const activeMember = event('team/member', { version: 2, teamId: TEAM, member: member({ phase: 'active' }) }, SessionSeq(1))
      const claimed = event('team/task', {
        version: 2, teamId: TEAM, task: task({ revision: 2, status: 'in_progress', ownerId: CHILD, writeScopes: ['src'] }),
      }, SessionSeq(2))
      const blocked = event('team/task', {
        version: 2, teamId: TEAM, task: task({ id: brandString<TeamTaskId>('task-2'), blockedBy: [brandString<TeamTaskId>('task-1')], writeScopes: ['src/web'] }),
      }, SessionSeq(3))
      const leadOwned = event('team/task', {
        version: 2, teamId: TEAM, task: task({ id: brandString<TeamTaskId>('task-3'), revision: 1, status: 'in_progress', ownerId: ROOT }),
      }, SessionSeq(4))
      const deleted = event('team/task', {
        version: 2, teamId: TEAM, task: task({ id: brandString<TeamTaskId>('task-3'), revision: 2, status: 'deleted', ownerId: ROOT }),
      }, SessionSeq(5))
      const state = project(ROOT, [memberEvent, activeMember, taskEvent, claimed, blocked, leadOwned, deleted])
      const view = teamProjectionView(state)
      expect(teamProjectionDefinition.wire.viewSchema.parse(view)).toEqual(view)
      expect(view).toMatchObject({
        enabled: true,
        tasks: [
          {
            id: 'task-1', revision: 2, subject: 'subject', description: 'description', status: 'in_progress',
            blockedBy: [], reads: [], writes: [{ kind: 'path', type: 'directory', path: 'src' }], ownerId: CHILD, ready: false,
          },
          {
            id: 'task-2', revision: 1, subject: 'subject', description: 'description', status: 'pending',
            blockedBy: ['task-1'], writes: [{ kind: 'path', type: 'directory', path: 'src/web' }], ready: false,
            conflicts: [{ taskId: 'task-1', access: 'write', resource: 'path:src/web' }],
          },
        ],
      })
      expect(view).not.toHaveProperty('failure')
      expect(teamProjectionView(state)).toBe(view)

      const withMail = teamProjectionDefinition.apply(state, { ...queuedEvent, seq: SessionSeq(6) })
      expect(teamProjectionView(withMail)).toBe(view)
      const withMember = teamProjectionDefinition.apply(withMail, event('team/member', {
        version: 2, teamId: TEAM, member: member({ id: brandString<SessionId>('child-b'), name: 'worker-b' }),
      }, SessionSeq(7)))
      expect(teamProjectionView(withMember)).toBe(view)
      expect(withMember).toBe(state)
    })

    it('publishes the failure with the last valid tasks', () => {
      const state = project(ROOT, [memberEvent, taskEvent, event('team/task', {
        version: 1 as 2, teamId: TEAM, task: task(),
      }, SessionSeq(2))])
      const view = teamProjectionView(state)
      expect(view.failure).toMatch(/unsupported Agent Teams event version 1/)
      expect(view).not.toHaveProperty('members')
      expect(view.tasks).toHaveLength(1)
      expect(teamProjectionDefinition.wire.viewSchema.parse(view)).toEqual(view)
    })

    it('drives live agentTeam publications per Session through the projection registry', async () => {
      const ctx = new Context()
      onTestFinished(() => ctx.fiber.dispose())
      await ctx.plugin(SessionStore)
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.sessionProjections.register(teamProjectionDefinition)
      const published: Array<{ session: SessionId; key: string; value: unknown }> = []
      ctx.sessionProjections.onChanged((session, key, value) => {
        published.push({ session: session.id, key, value })
      })
      const lead = await createLiveSession(ctx, { id: ROOT })
      const other = await createLiveSession(ctx, { id: brandString<SessionId>('other-root') })
      expect(ctx.sessionProjections.getProjections(lead).values['agentTeam']).toEqual({
        enabled: false,
        tasks: [],
      })

      lead.append('team/task', taskEvent.data)
      expect(published).toHaveLength(1)
      expect(published[0]).toMatchObject({
        session: ROOT,
        key: 'agentTeam',
        value: { tasks: [{ id: 'task-1', ready: true }] },
      })

      lead.append('team/message/queued', queuedEvent.data)
      lead.append('turn/start', { turn: 1 })
      expect(published).toHaveLength(1)

      other.append('team/task', { version: 2, teamId: brandString<TeamId>(other.id), task: task() })
      expect(published).toHaveLength(2)
      expect(published[1]).toMatchObject({
        session: other.id,
        value: { tasks: [{ id: 'task-1' }] },
      })
      expect(ctx.sessionProjections.getProjections(lead).values['agentTeam']).toMatchObject({
        tasks: [{ id: 'task-1' }],
      })
    })
  })
})

it('rejects a persisted owner name without an owner id', () => {
  const state = project(ROOT, [event('team/task', {
    version: 2, teamId: TEAM, task: task({ ownerName: 'reviewer' }),
  }, SessionSeq(0))])
  expect(state.failure).toContain('payload is invalid')
  expect(state.tasks).toEqual([])
})
