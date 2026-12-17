import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createLiveSession, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Commands from '@deepseek-ai/dsh-commands'
import SubagentService, { type SubagentActivation } from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import { bindSubagentActivation } from '../../../subagent/subagent/tests/manager-internals.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import TeamService from '../src/index.ts'
import type { TeamId, TeamResource, TeamTaskId } from '../src/types.ts'
import { teamProjectionDefinition } from '../src/projection.ts'
import type { TeamProjectionState } from '../src/projection.ts'
import { TestSessionQuery } from './test-session-query.ts'

const SIGNAL = new AbortController().signal
const directory = (path: string) => ({ kind: 'path', type: 'directory', path }) as const
const roots: string[] = []
const contexts: Context[] = []

/** Resident idle recipients exercise delivery without scheduling model work. */
async function resident(ctx: Context, root: Agent, id: string): Promise<Agent> {
  return (await ctx.agents.create({
    sessionId: brandString<SessionId>(id), agentOptions: { provider: 'mock', model: 'mock' },
    meta: { origin: 'subagent', parentSession: root.id },
    setup: (_ctx, agent) => { bindSubagentActivation(ctx, agent, root) },
  })).agent
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Detached Team state folded through the same projection definition as the service. */
function durable(agent: Agent): TeamProjectionState {
  let projected = teamProjectionDefinition.init(agent.session.header, agent.session.inheritedEventCount)
  for (const event of agent.session.snapshotEvents()) projected = teamProjectionDefinition.apply(projected, event)
  if (projected.failure !== undefined) throw new Error(projected.failure)
  return projected
}

async function setup(
  script: ConstructorParameters<typeof MockAdapter>[0],
  config: ConstructorParameters<typeof TeamService>[1] = {},
  enabled = true,
) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await mountWorkingDirectoryFixture(ctx)
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-team-'))
  roots.push(storageRoot)
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(SubagentService)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  const teamFiber = await ctx.plugin(TeamService, config)
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const lead = await ctx.agentLoop.create(brandString<SessionId>('team-root'), { provider: 'mock', model: 'mock' })
  if (enabled) await ctx.agentTeams.setEnabled(lead, true)
  return { ctx, lead, adapter, storageRoot, teamFiber }
}

function content(text: string) {
  return [{ type: 'text' as const, text }]
}

/** Start one teammate: a continuable child of the Lead. */
async function spawn(ctx: Context, lead: Agent, description: string | undefined, provider = 'spawn'): Promise<SubagentActivation> {
  const started = await ctx.subagents.startActivation({
    provider,
    label: `${description ?? 'shared'} responsibility`,
    prompt: content(`${description ?? 'shared'} initial`), parent: lead,
    signal: SIGNAL,
    delivery: 'parent',
  })
  return started
}

async function waitNoAgent(ctx: Context, id: SessionId): Promise<void> {
  await vi.waitFor(() => { expect(ctx.agents.get(id)).toBeUndefined() }, { timeout: 5_000 })
}

async function waitRunning(ctx: Context, id: SessionId): Promise<Agent> {
  return vi.waitFor(() => {
    const agent = ctx.agents.get(id)
    expect(agent?.status).toBe('running')
    return agent!
  }, { timeout: 5_000 })
}

describe('Tree-owned task boards', () => {
  it.each(['spawn', 'fork'])('shares the configured root mode with real %s children', async (provider) => {
    const { ctx, lead } = await setup(['hang', 'hang'], { defaultEnabled: true }, false)
    expect(durable(lead).enabled).toBe(true)
    const task = await ctx.agentTeams.createTask(lead, { subject: 'configured', description: 'shared board' })
    const started = await spawn(ctx, lead, 'configured child', provider)
    const child = await waitRunning(ctx, started.childId)
    expect(ctx.agentTeams.isEnabled(child)).toBe(true)
    expect(ctx.agentTeams.listTasks(child)).toEqual([task])
    expect(child.session.ownEvents().filter(event => event.type === 'team/mode')).toEqual([])
    await ctx.agentTeams.setEnabled(lead, false)
    expect(ctx.agentTeams.isEnabled(child)).toBe(false)
    const later = await spawn(ctx, lead, 'disabled child', provider)
    const laterChild = await waitRunning(ctx, later.childId)
    expect(ctx.agentTeams.isEnabled(laterChild)).toBe(false)
    await later.dispose()
    await started.dispose()
  })

  it.each([undefined, false])('leaves new roots off with defaultEnabled=%s', async (defaultEnabled) => {
    const { lead } = await setup([], defaultEnabled === undefined ? {} : { defaultEnabled }, false)
    expect(durable(lead).enabled).toBeUndefined()
    expect(lead.session.ownEvents().filter(event => event.type === 'team/mode')).toEqual([])
  })

  it.each([false, true])('preserves a selection saved during setup: %s', async (enabled) => {
    const { ctx } = await setup([], { defaultEnabled: true }, false)
    const handle = await ctx.agents.create({
      sessionId: brandString<SessionId>('selected-root'),
      setup: (_ctx, agent) => { agent.session.append('team/mode', { enabled }) },
    })
    expect(durable(handle.agent).enabled).toBe(enabled)
    expect(handle.agent.session.ownEvents().filter(event => event.type === 'team/mode')).toHaveLength(1)
    await handle.dispose()
  })

  it('initializes an ordinary fork independently of its inherited mode and tasks', async () => {
    const { ctx, lead } = await setup([], { defaultEnabled: true }, false)
    await ctx.agentTeams.createTask(lead, { subject: 'source', description: 'belongs to source' })
    await ctx.agentTeams.setEnabled(lead, false)
    const handle = await ctx.agents.create({
      sessionId: brandString<SessionId>('configured-fork'),
      seed: lead.session.snapshotEvents(),
      meta: { parentSession: lead.id, isSeeded: true },
      inheritedEventCount: SessionLogOffset(lead.session.seq),
    })
    expect(ctx.agentTeams.isEnabled(handle.agent)).toBe(true)
    expect(ctx.agentTeams.listTasks(handle.agent)).toEqual([])
    expect(handle.agent.session.ownEvents().filter(event => event.type === 'team/mode')).toHaveLength(1)
    await handle.dispose()
  })

  it('unregisters default initialization when the Team service unloads', async () => {
    const { ctx, teamFiber } = await setup([], { defaultEnabled: true }, false)
    await teamFiber.dispose()
    const handle = await ctx.agents.create({ sessionId: brandString<SessionId>('without-team') })
    expect(handle.agent.session.ownEvents().filter(event => event.type === 'team/mode')).toEqual([])
    await handle.dispose()
  })

  it('rejects Agent creation if saving the configured mode fails', async () => {
    const { ctx } = await setup([], { defaultEnabled: true }, false)
    const failure = new Error('mode save failed')
    const id = brandString<SessionId>('failed-mode-save')
    vi.spyOn(ctx.sessions, 'flush').mockRejectedValueOnce(failure)
    await expect(ctx.agents.create({ sessionId: id })).rejects.toBe(failure)
    expect(ctx.agents.get(id)).toBeUndefined()
    expect(ctx.sessions.get(id)).toBeUndefined()
  })

  it('does not register a Team slash command', async () => {
    const { ctx, lead } = await setup([], {}, false)
    await ctx.plugin(Commands)
    expect(ctx.commands.list(lead).some(command => command.name === 'team')).toBe(false)
  })

  it('rejects disabled task access and descendant mode changes without appending', async () => {
    const { ctx, lead } = await setup([], {}, false)
    const child = await resident(ctx, lead, 'mode-child')
    expect(ctx.agentTeams.isEnabled(lead)).toBe(false)
    expect(() => ctx.agentTeams.listTasks(lead)).toThrow('enable Agent Teams')
    await expect(ctx.agentTeams.createTask(lead, { subject: 'off', description: 'off' })).rejects.toThrow('enable Agent Teams')
    await expect(ctx.agentTeams.setEnabled(child, true)).rejects.toThrow('root Session')
    const cancel = new AbortController()
    cancel.abort(new Error('cancelled selection'))
    await expect(ctx.agentTeams.setEnabled(lead, true, cancel.signal)).rejects.toThrow('cancelled selection')
    expect(lead.session.ownEvents().filter(event => event.type === 'team/mode')).toEqual([])
  })

  it.each(['create', 'claim'] as const)('disables queued %s while an admitted reassignment finishes', async (action) => {
    const { ctx, lead } = await setup(['hang'])
    const { childId } = await spawn(ctx, lead, 'worker')
    const child = await waitRunning(ctx, childId)
    const task = await ctx.agentTeams.createTask(lead, { subject: 'work', description: 'retained assignment' })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const discover = ctx.subagents.listDescendants.bind(ctx.subagents)
    vi.spyOn(ctx.subagents, 'listDescendants').mockImplementationOnce(async (...args) => {
      entered.resolve(undefined)
      await release.promise
      return discover(...args)
    })
    const admitted = ctx.agentTeams.updateTask(lead, {
      taskId: task.id, expectedRevision: task.revision, action: 'reassign', owner: childId,
    })
    await entered.promise
    const queued = action === 'create'
      ? ctx.agentTeams.createTask(child, { subject: 'queued', description: 'must not start' })
      : ctx.agentTeams.updateTask(child, { taskId: task.id, expectedRevision: 2, action: 'claim' })
    const rejected = expect(queued).rejects.toMatchObject({ code: 'TEAM_DISABLED' })
    const disabling = ctx.agentTeams.setEnabled(lead, false)
    try {
      expect(ctx.agentTeams.isEnabled(child)).toBe(false)
      await disabling
      expect(ctx.agents.get(childId)).toBe(child)
    } finally {
      release.resolve(undefined)
      await Promise.allSettled([admitted, rejected, disabling])
    }
    await expect(admitted).resolves.toMatchObject({ revision: 2, ownerId: childId })
    await rejected
    await ctx.agentTeams.setEnabled(lead, true)
    expect(ctx.agentTeams.listTasks(lead)).toEqual([expect.objectContaining({ id: task.id, revision: 2, ownerId: childId })])
  })

  it('admits queued work using the latest selection after off then on', async () => {
    const { ctx, lead } = await setup([])
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const flush = ctx.sessions.flush.bind(ctx.sessions)
    vi.spyOn(ctx.sessions, 'flush').mockImplementationOnce(async (session) => {
      entered.resolve(undefined)
      await release.promise
      return await flush(session)
    })
    const admitted = ctx.agentTeams.createTask(lead, { subject: 'first', description: 'awaiting persistence' })
    await entered.promise
    const queued = ctx.agentTeams.createTask(lead, { subject: 'second', description: 'uses latest mode' })
    const disabling = ctx.agentTeams.setEnabled(lead, false)
    const enabling = ctx.agentTeams.setEnabled(lead, true)
    try {
      expect(ctx.agentTeams.isEnabled(lead)).toBe(true)
      expect(lead.session.ownEvents().filter(event => event.type === 'team/mode').map(event => event.data.enabled))
        .toEqual([true, false, true])
      await Promise.all([disabling, enabling])
    } finally {
      release.resolve(undefined)
      await Promise.allSettled([admitted, queued, disabling, enabling])
    }
    await expect(queued).resolves.toMatchObject({ subject: 'second' })
    expect(ctx.agentTeams.listTasks(lead).map(task => task.subject)).toEqual(['first', 'second'])
  })

  it.each([false, true])('keeps Team unavailable without storage (flush observer: %s)', async (hasFlushObserver) => {
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(SubagentService)
    if (hasFlushObserver) ctx.on('session/flush', () => undefined)
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('team-flush-observer') })
    expect(await ctx.sessions.flush(session)).toBe(hasFlushObserver)

    await ctx.plugin(TeamService)

    expect(ctx.get('sessionPersistence')).toBeUndefined()
    expect(ctx.get('agentTeams') === undefined).toBe(true)
  })

  it('rejects reads and mutations after a Team projection fails', async () => {
    const { ctx, lead } = await setup([])
    lead.session.append('team/task', {
      version: 2,
      teamId: brandString<TeamId>(lead.id),
      task: {
        id: brandString<TeamTaskId>('task-1'), revision: 2, subject: 'invalid', description: 'missing initial revision',
        status: 'pending', blockedBy: [], writeScopes: [],
      },
    })
    const corrupt = { name: 'TeamError', code: 'TEAM_STATE_CORRUPT', message: expect.stringContaining('must begin at revision 1') as string }
    expect(() => ctx.agentTeams.listTasks(lead)).toThrow(expect.objectContaining(corrupt))
    const eventCount = lead.session.snapshotEvents().length
    await expect(ctx.agentTeams.createTask(lead, { subject: 'blocked', description: 'blocked' }))
      .rejects.toMatchObject(corrupt)
    expect(lead.session.snapshotEvents()).toHaveLength(eventCount)
  })

  it('propagates unavailable subagent runtime errors', async () => {
    const { ctx, lead } = await setup([])
    const failure = new Error('runtime unavailable')
    vi.spyOn(ctx.subagents, 'rootOf').mockImplementation(() => { throw failure })
    expect(() => ctx.agentTeams.listTasks(lead)).toThrow(failure)
  })

  it('rejects task limits that are not positive safe integers and removed configuration keys', async () => {
    for (const value of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(setup([], { maxTasks: value })).rejects.toThrow()
    }
    for (const value of [1, 2.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(setup([], { writeHotspotThreshold: value })).rejects.toThrow('writeHotspotThreshold')
    }
    for (const value of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(setup([], { resourceReviewMinMs: value })).rejects.toThrow('resourceReviewMinMs')
    }
    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(setup([], { resourceReviewBudgetMs: value })).rejects.toThrow('resourceReviewBudgetMs')
    }
    for (const key of ['maxMembers', 'maxMessageBytes', 'disposalTimeoutMs']) {
      await expect(setup([], { [key]: 1 })).rejects.toThrow(`${key} is no longer supported`)
    }
  })

  it('makes every root a Lead and every live subagent below it a teammate', async () => {
    const { ctx, lead } = await setup(['hang', 'hang', 'hang'])
    const namedActivation = await spawn(ctx, lead, 'alpha')
    const named = await waitRunning(ctx, namedActivation.childId)
    const unnamed = await waitRunning(ctx, (await spawn(ctx, lead, undefined)).childId)
    const grandchildId = (await ctx.subagents.startActivation({
      provider: 'spawn', label: 'nested', delivery: 'caller', signal: SIGNAL,
      prompt: content('nested'), parent: named,
    })).childId
    const grandchild = await waitRunning(ctx, grandchildId)

    const shared = await ctx.agentTeams.createTask(lead, { subject: 'shared', description: 'visible at every depth' })
    for (const agent of [lead, named, unnamed, grandchild]) {
      expect(ctx.agentTeams.getTask(agent, shared.id).id).toBe(shared.id)
    }

    await namedActivation.dispose()
    await waitNoAgent(ctx, named.id)
    const task = await ctx.agentTeams.createTask(grandchild, { subject: 'still active', description: 'creator offline' })
    expect(ctx.agentTeams.listTasks(lead).map(row => row.id)).toContain(task.id)

    const impostor = { ...lead } as Agent
    expect(() => ctx.agentTeams.listTasks(impostor)).toThrow(expect.objectContaining({ code: 'UNAUTHORIZED' }))

    await ctx.subagents.drainDescendants([lead])
    await Promise.all([waitNoAgent(ctx, grandchild.id), waitNoAgent(ctx, named.id), waitNoAgent(ctx, unnamed.id)])
  })

  it('treats an ordinary fork as a new Root Team and filters inherited Team state', async () => {
    const { ctx, lead } = await setup([textResponse('alpha done')])
    const alpha = (await spawn(ctx, lead, 'alpha')).childId
    await waitNoAgent(ctx, alpha)
    await ctx.agentTeams.createTask(lead, { subject: 'parent task', description: 'belongs to parent' })
    const handle = await ctx.agents.create({
      sessionId: brandString<SessionId>('ordinary-fork'),
      seed: lead.session.snapshotEvents(),
      meta: { parentSession: lead.id, isSeeded: true },
      inheritedEventCount: SessionLogOffset(lead.session.seq),
      agentOptions: { provider: 'mock', model: 'mock' },
    })

    expect(durable(handle.agent)).toMatchObject({ tasks: [] })
    expect(ctx.agentTeams.isEnabled(handle.agent)).toBe(false)
    await ctx.agentTeams.setEnabled(handle.agent, true)
    const task = await ctx.agentTeams.createTask(handle.agent, { subject: 'fork task', description: 'independent' })
    await expect(ctx.agentTeams.updateTask(handle.agent, {
      taskId: task.id, expectedRevision: 1, action: 'reassign', owner: alpha,
    })).rejects.toMatchObject({ code: 'TEAM_MEMBER_NOT_FOUND' })
    await handle.dispose()
  })

  it('clears a prior owner name when reassigning to an unnamed historical member', async () => {
    const { ctx, lead } = await setup([])
    const legacy = await resident(ctx, lead, 'legacy-worker')
    lead.session.append('subagent/catalog', {
      version: 0, childId: legacy.id, childCreatedAt: legacy.session.header.createdAt,
      mode: 'continuable', label: 'Historical worker',
    })
    const created = await ctx.agentTeams.createTask(lead, { subject: 'Review', description: 'Historical assignment' })
    const claimed = await ctx.agentTeams.updateTask(lead, {
      taskId: created.id, expectedRevision: created.revision, action: 'claim',
    })
    expect(claimed.ownerName).toBe('lead')
    const reassigned = await ctx.agentTeams.updateTask(lead, {
      taskId: created.id, expectedRevision: claimed.revision, action: 'reassign', owner: legacy.id,
    })
    expect(reassigned.ownerId).toBe(legacy.id)
    expect(reassigned).not.toHaveProperty('ownerName')
  })

  it('assigns deep descendants by id and rejects historical roster authority', async () => {
    const { ctx, lead } = await setup(['hang', 'hang'])
    const child = await waitRunning(ctx, (await spawn(ctx, lead, 'parent')).childId)
    const grandchild = await waitRunning(ctx, (await spawn(ctx, child, 'nested')).childId)
    const task = await ctx.agentTeams.createTask(lead, { subject: 'nested work', description: 'deep assignment' })
    const assigned = await ctx.agentTeams.updateTask(lead, {
      taskId: task.id, expectedRevision: task.revision, action: 'reassign', owner: grandchild.id,
    })
    expect(assigned).toMatchObject({ ownerId: grandchild.id, ownerName: 'agent-1/agent-1' })
    for (const phase of ['provisioning', 'active'] as const) {
      lead.session.append('team/member', {
        version: 2, teamId: brandString<TeamId>(lead.id),
        member: { id: brandString<SessionId>('old-child'), name: 'legacy', description: 'old', provider: 'spawn', context: 'fresh', phase },
      })
    }
    for (const owner of [brandString<SessionId>('old-child'), brandString<SessionId>('nested'), brandString<SessionId>('unrelated-root')]) {
      await expect(ctx.agentTeams.updateTask(lead, {
        taskId: task.id, expectedRevision: assigned.revision, action: 'reassign', owner,
      })).rejects.toMatchObject({ code: 'TEAM_MEMBER_NOT_FOUND' })
    }
  })

  it('constructs with the default task limit and serializes concurrent task commits', async () => {
    const { ctx, lead, teamFiber } = await setup([], {}, false)
    await teamFiber.dispose()
    class DirectTeamService extends TeamService {
      initialize(): Promise<void> { return this[Service.init]() }
    }
    const direct = new DirectTeamService(ctx)
    await direct.initialize()
    expect(direct.isEnabled(lead)).toBe(false)
    await direct.setEnabled(lead, true)
    const [first, second] = await Promise.all([
      direct.createTask(lead, { subject: 'one', description: 'one' }),
      direct.createTask(lead, { subject: 'two', description: 'two' }),
    ])
    expect([first.id, second.id]).toEqual([brandString<TeamTaskId>('task-1'), brandString<TeamTaskId>('task-2')])
  })

  it.each([
    ['create', 'disposed'], ['claim', 'disposed'], ['create', 'cancelled'], ['claim', 'cancelled'],
  ] as const)('rejects a queued %s after its caller is %s', async (action, stopped) => {
    const { ctx, lead } = await setup([])
    const child = await ctx.agents.create({
      sessionId: brandString<SessionId>('queued-caller'), agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: lead.id },
      setup: (_ctx, agent) => { bindSubagentActivation(ctx, agent, lead) },
    })
    const task = await ctx.agentTeams.createTask(lead, { subject: 'existing', description: 'remains unclaimed' })
    const flush = ctx.sessions.flush.bind(ctx.sessions)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    vi.spyOn(ctx.sessions, 'flush').mockImplementationOnce(async (session) => {
      entered.resolve(undefined)
      await release.promise
      return await flush(session)
    })
    const creating = ctx.agentTeams.createTask(lead, { subject: 'blocking', description: 'holds the transaction queue' })
    try {
      await entered.promise
      const controller = new AbortController()
      const queued = action === 'create'
        ? ctx.agentTeams.createTask(child.agent, { subject: 'stopped', description: 'must not be committed' }, controller.signal)
        : ctx.agentTeams.updateTask(child.agent, { taskId: task.id, expectedRevision: task.revision, action: 'claim' }, controller.signal)
      const rejected = expect(queued).rejects.toMatchObject(stopped === 'disposed' ? { code: 'UNAUTHORIZED' } : { name: 'AbortError' })
      if (stopped === 'disposed') await child.dispose()
      else controller.abort()
      release.resolve(undefined)
      await creating
      await rejected
      expect(ctx.agentTeams.listTasks(lead).map(item => item.subject)).toEqual(['existing', 'blocking'])
      expect(ctx.agentTeams.getTask(lead, task.id)).toMatchObject({ revision: 1, status: 'pending' })
      expect(lead.inbox.nextStep).toHaveLength(0)
    } finally {
      release.resolve(undefined)
      await creating
    }
  })

  it('does not treat a descriptor-backed Session without a parent as a Team member', async () => {
    const { ctx, lead } = await setup([])
    lead.session.append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'forged' })
    expect(() => ctx.agentTeams.listTasks(lead)).toThrow(expect.objectContaining({ code: 'UNAUTHORIZED' }))
  })

  it('does not reinterpret an orphaned subagent child as a Team root', async () => {
    const { ctx } = await setup([textResponse('ordinary child done'), textResponse('orphan turn')])
    const parent = await ctx.agents.create({
      sessionId: brandString<SessionId>('temporary-parent'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const child = (await spawn(ctx, parent.agent, 'orphan')).childId
    await waitNoAgent(ctx, child)
    await parent.dispose()
    const orphan = await ctx.agents.resume({
      resumeSessionId: child,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    expect(() => ctx.agentTeams.listTasks(orphan.agent)).toThrow(expect.objectContaining({ code: 'UNAUTHORIZED' }))
    orphan.agent.followup(createUserMessage({ content: content('run without a Team'), source: { kind: 'user' } }))
    await orphan.agent.whenIdle()
    await orphan.dispose()

    const rootWithOfflineSource = await ctx.agents.create({
      sessionId: brandString<SessionId>('orphan-ordinary-root'),
      meta: { parentSession: brandString<SessionId>('absent-parent') },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await ctx.agentTeams.setEnabled(rootWithOfflineSource.agent, true)
    expect(ctx.agentTeams.listTasks(rootWithOfflineSource.agent)).toEqual([])
    await rootWithOfflineSource.dispose()
  })
})

describe('Team shared task DAG', () => {
  it('fails loudly when the durable numeric task id space is exhausted', async () => {
    const { ctx, lead } = await setup([])
    const id = brandString<TeamTaskId>(`task-${Number.MAX_SAFE_INTEGER}`)
    lead.session.append('team/task', {
      version: 2,
      teamId: brandString<TeamId>(lead.id),
      task: {
        id,
        revision: 1,
        subject: 'last numeric task',
        description: 'occupies the final safe numeric task id',
        status: 'pending',
        blockedBy: [],
        writeScopes: [],
      },
    })
    await ctx.sessions.flush(lead.session)

    await expect(ctx.agentTeams.createTask(lead, {
      subject: 'cannot allocate',
      description: 'no safe numeric task id remains',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_LIMIT' })
  })

  it('bounds non-deleted tasks while retaining deleted task ids as tombstones', async () => {
    const { ctx, lead } = await setup([], { maxTasks: 1 })
    const first = await ctx.agentTeams.createTask(lead, { subject: 'first', description: 'first task' })
    await expect(ctx.agentTeams.createTask(lead, { subject: 'overflow', description: 'overflow task' }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_LIMIT' })

    const deleted = await ctx.agentTeams.updateTask(lead, {
      taskId: first.id,
      expectedRevision: first.revision,
      action: 'delete',
    })
    const second = await ctx.agentTeams.createTask(lead, { subject: 'second', description: 'second task' })
    expect(deleted.status).toBe('deleted')
    expect(second.id).toBe(brandString<TeamTaskId>('task-2'))
    expect(ctx.agentTeams.getTask(lead, first.id).status).toBe('deleted')
    expect(ctx.agentTeams.listTasks(lead).map(task => task.id)).toEqual([second.id])
  })

  it('enforces CAS, ownership, dependencies, transitions, and write-scope warnings', async () => {
    const { ctx, lead } = await setup(['hang', 'hang', textResponse('beta integrated update')])
    const firstMember = await spawn(ctx, lead, 'alpha')
    const alpha = await waitRunning(ctx, firstMember.childId)
    const secondMember = await spawn(ctx, lead, 'beta')
    const beta = await waitRunning(ctx, secondMember.childId)

    const first = await ctx.agentTeams.createTask(alpha, {
      subject: 'first',
      description: 'first task',
      writes: [directory('src'), directory('./src'), directory('src')],
    })
    const second = await ctx.agentTeams.createTask(beta, {
      subject: 'second',
      description: 'second task',
      blockedBy: [first.id],
      writes: [directory('src/feature')],
    })
    expect(first.writes).toEqual([directory('src')])
    await expect(ctx.agentTeams.updateTask(beta, {
      taskId: second.id,
      expectedRevision: second.revision,
      action: 'claim',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })

    const claimed = await ctx.agentTeams.updateTask(alpha, {
      taskId: first.id,
      expectedRevision: first.revision,
      action: 'claim',
    })
    await expect(ctx.agentTeams.updateTask(beta, {
      taskId: first.id,
      expectedRevision: claimed.revision,
      action: 'claim',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_ALREADY_CLAIMED' })
    expect(ctx.agentTeams.getTask(beta, second.id)).toMatchObject({
      ready: false,
      conflicts: [{ taskId: first.id, access: 'write', resource: 'path:src/feature' }],
    })
    await expect(ctx.agentTeams.updateTask(beta, {
      taskId: first.id,
      expectedRevision: claimed.revision,
      action: 'edit',
      subject: 'stolen',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_UNAUTHORIZED' })
    await expect(ctx.agentTeams.updateTask(alpha, {
      taskId: first.id,
      expectedRevision: first.revision,
      action: 'complete',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_STALE_REVISION' })

    const completed = await ctx.agentTeams.updateTask(alpha, {
      taskId: first.id,
      expectedRevision: claimed.revision,
      action: 'complete',
    })
    expect(completed.status).toBe('completed')
    expect(ctx.agentTeams.getTask(beta, second.id).ready).toBe(true)
    const secondClaim = await ctx.agentTeams.updateTask(beta, {
      taskId: second.id,
      expectedRevision: second.revision,
      action: 'claim',
    })
    const released = await ctx.agentTeams.updateTask(beta, {
      taskId: second.id,
      expectedRevision: secondClaim.revision,
      action: 'release',
    })
    expect(released).toMatchObject({ status: 'pending', ready: true })
    expect('ownerId' in released).toBe(false)
    expect('ownerName' in released).toBe(false)

    await Promise.all([firstMember.dispose(), secondMember.dispose()])
    await Promise.all([waitNoAgent(ctx, alpha.id), waitNoAgent(ctx, beta.id)])
  })

  it.each(['complete', 'delete'] as const)('clears resolved conflicts and keeps them clear after %s', async (action) => {
    const { ctx, lead } = await setup([])
    const active = await ctx.agentTeams.createTask(lead, { subject: 'active', description: 'active', writes: [directory('src')] })
    await ctx.agentTeams.updateTask(lead, { taskId: active.id, expectedRevision: 1, action: 'claim' })
    const task = await ctx.agentTeams.createTask(lead, { subject: 'overlap', description: 'overlap', writes: [directory('src/feature')] })
    expect(task.conflicts).toMatchObject([{ taskId: active.id, access: 'write', resource: 'path:src/feature' }])
    await expect(ctx.agentTeams.updateTask(lead, { taskId: task.id, expectedRevision: task.revision, action: 'claim' }))
      .rejects.toMatchObject({ code: 'TEAM_RESOURCE_CONFLICT' })
    await ctx.agentTeams.updateTask(lead, { taskId: active.id, expectedRevision: 2, action: 'release' })
    await expect(ctx.agentTeams.updateTask(lead, { taskId: task.id, expectedRevision: task.revision, action: 'claim' }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    await ctx.agentTeams.updateTask(lead, { taskId: active.id, expectedRevision: 3, action: 'edit', writes: [] })
    const claimed = await ctx.agentTeams.updateTask(lead, { taskId: task.id, expectedRevision: task.revision, action: 'claim' })
    expect(claimed.conflicts).toBeUndefined()
    const finished = await ctx.agentTeams.updateTask(lead, { taskId: task.id, expectedRevision: claimed.revision, action })
    expect(finished.conflicts).toBeUndefined()
    expect(ctx.agentTeams.getTask(lead, task.id).conflicts).toBeUndefined()
    expect(ctx.agentTeams.getTask(lead, active.id).conflicts).toBeUndefined()
    if (action === 'complete') {
      const reopened = await ctx.agentTeams.updateTask(lead, { taskId: task.id, expectedRevision: finished.revision, action: 'reopen' })
      expect(reopened.ready).toBe(true)
    }
  })

  it('rejects malformed scopes and every invalid dependency relation', async () => {
    const { ctx, lead } = await setup([])
    const first = await ctx.agentTeams.createTask(lead, { subject: 'one', description: 'one' })
    const second = await ctx.agentTeams.createTask(lead, {
      subject: 'two', description: 'two', blockedBy: [first.id],
    })
    await expect(ctx.agentTeams.createTask(lead, {
      subject: 'bad', description: 'bad', blockedBy: [brandString<TeamTaskId>('missing')],
    })).rejects.toMatchObject({ code: 'TEAM_TASK_NOT_FOUND' })
    await expect(ctx.agentTeams.updateTask(lead, {
      taskId: first.id,
      expectedRevision: first.revision,
      action: 'set_dependencies',
      blockedBy: [second.id],
    })).rejects.toMatchObject({ code: 'TEAM_TASK_DEPENDENCY_CYCLE' })
    await expect(ctx.agentTeams.updateTask(lead, {
      taskId: first.id,
      expectedRevision: first.revision,
      action: 'set_dependencies',
      blockedBy: [first.id],
    })).rejects.toMatchObject({ code: 'TEAM_TASK_DEPENDENCY_CYCLE' })
    await expect(ctx.agentTeams.updateTask(lead, {
      taskId: first.id,
      expectedRevision: first.revision,
      action: 'set_dependencies',
      blockedBy: [second.id, second.id],
    })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
    for (const scope of ['', '.', '..', '/root', 'C:\\root', 'C:root', 'a//b', 'a/../b']) {
      await expect(ctx.agentTeams.createTask(lead, {
        subject: 'scope', description: 'scope', writes: [directory(scope)],
      })).rejects.toMatchObject({ code: 'TEAM_INVALID_WRITE_SCOPE' })
    }
  })

  it('rejects incomplete mutations, invalid transitions, and deletion of a live blocker', async () => {
    const { ctx, lead } = await setup([])
    await expect(ctx.agentTeams.createTask(lead, { subject: ' ', description: 'invalid' }))
      .rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
    await expect(ctx.agentTeams.createTask(lead, { subject: 'invalid', description: '' }))
      .rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
    await expect(ctx.agentTeams.createTask(lead, { subject: 'x'.repeat(201), description: 'too long' }))
      .rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
    const blocker = await ctx.agentTeams.createTask(lead, { subject: 'blocker', description: 'blocker' })
    await ctx.agentTeams.createTask(lead, {
      subject: 'dependent', description: 'dependent', blockedBy: [blocker.id],
    })
    expect(() => ctx.agentTeams.getTask(lead, brandString<TeamTaskId>('missing')))
      .toThrow(expect.objectContaining({ code: 'TEAM_TASK_NOT_FOUND' }))
    for (const action of ['release', 'complete', 'reopen'] as const) {
      await expect(ctx.agentTeams.updateTask(lead, {
        taskId: blocker.id,
        expectedRevision: blocker.revision,
        action,
      })).rejects.toMatchObject({ code: 'TEAM_TASK_INVALID_TRANSITION' })
    }
    await expect(ctx.agentTeams.updateTask(lead, {
      taskId: blocker.id,
      expectedRevision: blocker.revision,
      action: 'edit',
    })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
    await expect(ctx.agentTeams.updateTask(lead, {
      taskId: blocker.id,
      expectedRevision: blocker.revision,
      action: 'set_dependencies',
    })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
    await expect(ctx.agentTeams.updateTask(lead, {
      taskId: blocker.id,
      expectedRevision: blocker.revision,
      action: 'delete',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_HAS_DEPENDENTS' })
  })

  it('supports Lead reassignment, completion, reopen, and deletion permissions', async () => {
    const { ctx, lead } = await setup(['hang'])
    const started = await spawn(ctx, lead, 'owner')
    const owner = await waitRunning(ctx, started.childId)
    const task = await ctx.agentTeams.createTask(owner, { subject: 'lifecycle', description: 'lifecycle' })
    const assigned = await ctx.agentTeams.updateTask(lead, {
      taskId: task.id,
      expectedRevision: task.revision,
      action: 'reassign',
      owner: owner.id,
    })
    await expect(ctx.agentTeams.updateTask(owner, {
      taskId: task.id,
      expectedRevision: assigned.revision,
      action: 'reassign',
      owner: lead.id,
    })).rejects.toMatchObject({ code: 'TEAM_LEAD_REQUIRED' })
    const complete = await ctx.agentTeams.updateTask(owner, {
      taskId: task.id,
      expectedRevision: assigned.revision,
      action: 'complete',
    })
    await expect(ctx.agentTeams.updateTask(lead, {
      taskId: task.id,
      expectedRevision: complete.revision,
      action: 'reassign',
      owner: lead.id,
    })).rejects.toMatchObject({ code: 'TEAM_TASK_INVALID_TRANSITION' })
    const reopened = await ctx.agentTeams.updateTask(owner, {
      taskId: task.id,
      expectedRevision: complete.revision,
      action: 'reopen',
    })
    expect(reopened).not.toHaveProperty('ownerId')
    expect(reopened).not.toHaveProperty('ownerName')
    const claimed = await ctx.agentTeams.updateTask(owner, {
      taskId: task.id,
      expectedRevision: reopened.revision,
      action: 'claim',
    })
    const deleted = await ctx.agentTeams.updateTask(owner, {
      taskId: task.id,
      expectedRevision: claimed.revision,
      action: 'delete',
    })
    expect(deleted.status).toBe('deleted')
    expect(ctx.agentTeams.listTasks(lead)).toEqual([])
    await expect(ctx.agentTeams.updateTask(owner, {
      taskId: task.id,
      expectedRevision: deleted.revision,
      action: 'edit',
      subject: 'late',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_DELETED' })
    await started.dispose()
    await waitNoAgent(ctx, owner.id)
  })

  it('covers partial edits, Lead ownership, unassignment, and blocked reassignment', async () => {
    const { ctx, lead } = await setup(['hang'])
    const started = await spawn(ctx, lead, 'editor')
    const editor = await waitRunning(ctx, started.childId)
    const blocker = await ctx.agentTeams.createTask(lead, { subject: 'blocker', description: 'blocker' })
    const task = await ctx.agentTeams.createTask(lead, {
      subject: 'draft',
      description: 'draft description',
      blockedBy: [blocker.id],
    })
    await expect(ctx.agentTeams.updateTask(lead, {
      taskId: brandString<TeamTaskId>('missing-update'), expectedRevision: 1, action: 'delete',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_NOT_FOUND' })
    await expect(ctx.agentTeams.updateTask(lead, {
      taskId: task.id, expectedRevision: task.revision, action: 'reassign', owner: editor.id,
    })).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })

    const leadClaim = await ctx.agentTeams.updateTask(lead, {
      taskId: blocker.id, expectedRevision: blocker.revision, action: 'claim',
    })
    expect(leadClaim).toMatchObject({ ownerId: lead.id, ownerName: 'lead' })
    const completedBlocker = await ctx.agentTeams.updateTask(lead, {
      taskId: blocker.id, expectedRevision: leadClaim.revision, action: 'complete',
    })
    expect(completedBlocker.status).toBe('completed')
    const assigned = await ctx.agentTeams.updateTask(lead, {
      taskId: task.id, expectedRevision: task.revision, action: 'reassign', owner: editor.id,
    })
    const subject = await ctx.agentTeams.updateTask(editor, {
      taskId: task.id, expectedRevision: assigned.revision, action: 'edit', subject: 'edited subject',
    })
    const description = await ctx.agentTeams.updateTask(editor, {
      taskId: task.id,
      expectedRevision: subject.revision,
      action: 'edit',
      description: 'edited description',
    })
    const scopes = await ctx.agentTeams.updateTask(editor, {
      taskId: task.id,
      expectedRevision: description.revision,
      action: 'edit',
      writes: [directory('src/nested')],
    })
    expect(scopes).toMatchObject({
      subject: 'edited subject',
      description: 'edited description',
      writes: [directory('src/nested')],
    })
    await started.dispose()
    await waitNoAgent(ctx, editor.id)
    const unassigned = await ctx.agentTeams.updateTask(lead, {
      taskId: task.id, expectedRevision: scopes.revision, action: 'reassign',
    })
    expect(unassigned).toMatchObject({ status: 'pending' })
    expect('ownerId' in unassigned).toBe(false)
    expect('ownerName' in unassigned).toBe(false)

    const narrowed = await ctx.agentTeams.updateTask(lead, {
      taskId: task.id, expectedRevision: unassigned.revision, action: 'edit', writes: [],
    })
    const broad = await ctx.agentTeams.createTask(lead, {
      subject: 'broad scope', description: 'broad scope', writes: [directory('src')],
    })
    const narrow = await ctx.agentTeams.createTask(lead, {
      subject: 'narrow scope', description: 'narrow scope', writes: [directory('src/nested')],
    })
    const disjoint = await ctx.agentTeams.createTask(lead, {
      subject: 'disjoint scope', description: 'disjoint scope', writes: [directory('docs')],
    })
    await ctx.agentTeams.updateTask(lead, {
      taskId: broad.id, expectedRevision: broad.revision, action: 'claim',
    })
    await expect(ctx.agentTeams.updateTask(lead, {
      taskId: narrow.id, expectedRevision: narrow.revision, action: 'claim',
    })).rejects.toMatchObject({ code: 'TEAM_RESOURCE_CONFLICT' })
    await ctx.agentTeams.updateTask(lead, {
      taskId: disjoint.id, expectedRevision: disjoint.revision, action: 'claim',
    })
    expect(ctx.agentTeams.getTask(lead, narrow.id).conflicts).toMatchObject([{ taskId: broad.id, access: 'write' }])

    await ctx.agentTeams.updateTask(lead, { taskId: broad.id, expectedRevision: 2, action: 'release' })
    const rootAssigned = await ctx.agentTeams.updateTask(lead, {
      taskId: task.id, expectedRevision: narrowed.revision, action: 'reassign', owner: lead.id,
    })
    expect(rootAssigned).toMatchObject({ status: 'in_progress', ownerId: lead.id, ownerName: 'lead' })
  })
})

describe('Task-board persistence', () => {
  it('commits tasks without writing inboxes or starting idle agents', async () => {
    const { ctx, lead, adapter } = await setup([])
    const alpha = await resident(ctx, lead, 'notify-alpha')
    const beta = (await ctx.agents.create({
      sessionId: brandString<SessionId>('notify-beta'), meta: { origin: 'subagent', parentSession: alpha.id },
      agentOptions: { provider: 'mock', model: 'mock' },
      setup: (_ctx, agent) => { bindSubagentActivation(ctx, agent, lead, [lead.id, alpha.id]) },
    })).agent
    const unrelated = await ctx.agentLoop.create(brandString<SessionId>('unrelated'), { provider: 'mock', model: 'mock' })
    const unbound = (await ctx.agents.create({
      sessionId: brandString<SessionId>('unbound-subagent'),
      meta: { origin: 'subagent', parentSession: lead.id },
      agentOptions: { provider: 'mock', model: 'mock' },
    })).agent
    const first = await ctx.agentTeams.createTask(lead, { subject: 'one', description: 'first change' })
    await ctx.agentTeams.updateTask(beta, {
      taskId: first.id, expectedRevision: first.revision, action: 'claim',
    })
    for (const agent of [lead, alpha, beta, unrelated, unbound]) {
      expect(agent.inbox.nextStep).toHaveLength(0)
      expect(agent.inbox.nextTurn).toHaveLength(0)
      expect(agent.status).toBe('idle')
      expect(agent.session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced')).toHaveLength(0)
    }
    expect(adapter.requests).toHaveLength(0)
  })

  it('resolves task commits only after persistence succeeds', async () => {
    const { ctx, lead } = await setup([])
    const flush = ctx.sessions.flush.bind(ctx.sessions)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    vi.spyOn(ctx.sessions, 'flush').mockImplementationOnce(async (session) => {
      entered.resolve(undefined)
      await release.promise
      return await flush(session)
    })
    let committed = false
    const creating = ctx.agentTeams.createTask(lead, { subject: 'one', description: 'wait for flush' }).then((task) => {
      committed = true
      return task
    })
    try {
      await entered.promise
      expect(committed).toBe(false)
    } finally {
      release.resolve(undefined)
      await creating
    }
    expect(committed).toBe(true)
    vi.spyOn(ctx.sessions, 'flush').mockRejectedValueOnce(new Error('storage unavailable'))
    await expect(ctx.agentTeams.createTask(lead, { subject: 'two', description: 'failed flush' })).rejects.toMatchObject({
      code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED',
      message: 'task "task-2" revision 1 is visible, but persistence was not confirmed; read the task before retrying',
      cause: new Error('storage unavailable'),
    })
    expect(ctx.agentTeams.getTask(lead, brandString<TeamTaskId>('task-2'))).toMatchObject({ subject: 'two', revision: 1 })
    expect(ctx.agentTeams.listTasks(lead)).toHaveLength(2)
    await expect(ctx.agentTeams.updateTask(lead, {
      taskId: brandString<TeamTaskId>('task-1'), expectedRevision: 99, action: 'claim',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_STALE_REVISION' })
  })

  it('reports unconfirmed task revisions when no flush listener participates', async () => {
    const { ctx, lead } = await setup([])
    vi.spyOn(ctx.sessions, 'flush').mockResolvedValue(false)

    await expect(ctx.agentTeams.createTask(lead, { subject: 'unconfirmed', description: 'read before retrying' }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED' })
    const taskId = brandString<TeamTaskId>('task-1')
    expect(ctx.agentTeams.getTask(lead, taskId)).toMatchObject({ subject: 'unconfirmed', revision: 1 })

    await expect(ctx.agentTeams.updateTask(lead, { taskId, expectedRevision: 1, action: 'claim' }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED' })
    expect(ctx.agentTeams.getTask(lead, taskId)).toMatchObject({ revision: 2, ownerId: lead.id })
  })

})


describe('Team resource graph', () => {
  const left = { kind: 'path', type: 'file', path: 'src/left' } as const
  const right = { ...left, path: 'src/right' }

  describe('explicit resource requests and observed writes', () => {
    async function claimWriter(board: TeamService, owner: Agent, resource: TeamResource) {
      const task = await board.createTask(owner, { subject: resource.path, description: 'write', writes: [resource] })
      return board.updateTask(owner, { taskId: task.id, expectedRevision: task.revision, action: 'claim' })
    }

    it('withdraws the request when a selected producer releases without publishing', async () => {
      const { ctx, lead } = await setup(['hang'])
      const board = ctx.agentTeams
      const writer = await claimWriter(board, lead, left)
      const started = await spawn(ctx, lead, 'waiting for an output')
      const worker = await waitRunning(ctx, started.childId)
      const reader = await claimWriter(board, worker, right)
      const pending = board.updateTask(worker, {
        taskId: reader.id, action: 'edit', expectedRevision: reader.revision, waitForResources: true,
        reads: [{ ...left, producer: writer.id }],
      })
      await vi.waitFor(() => { expect(board.getTask(lead, reader.id).suspended).toBe(true) })
      const failure = expect(pending).rejects.toMatchObject({ code: 'TEAM_RESOURCE_VERSION_UNAVAILABLE' })
      await board.updateTask(lead, { taskId: writer.id, action: 'complete', expectedRevision: writer.revision })
      await failure
      expect(board.getTask(lead, reader.id)).toMatchObject({ ownerId: worker.id, reads: [], writes: [right] })
      expect(durable(lead).waits).toEqual([])
      expect(ctx.subagents.capacityOf(lead).running).toBe(1)
      await started.dispose()
    })

    it('lends the worker slot during a read conflict and resumes with the expanded grant after release', async () => {
      const { ctx, lead } = await setup(['hang'])
      const board = ctx.agentTeams
      const writer = await claimWriter(board, lead, left)
      const started = await spawn(ctx, lead, 'consumer')
      const worker = await waitRunning(ctx, started.childId)
      const consumer = await claimWriter(board, worker, right)
      const controller = new AbortController()
      expect(ctx.subagents.capacityOf(lead).running).toBe(1)
      const edit = {
        taskId: consumer.id, expectedRevision: consumer.revision, action: 'edit', waitForResources: true, reads: [left],
      } as const
      const pending = board.updateTask(worker, edit, controller.signal)
      try {
        await vi.waitFor(() => { expect(ctx.subagents.capacityOf(lead).running).toBe(0) })
        expect(board.getTask(lead, consumer.id)).toMatchObject({
          revision: consumer.revision, suspended: true, reads: [], writes: [right], requestedAccess: { reads: [left] },
        })
        expect(board.listResources(lead).find(row => row.resource.path === left.path)).toMatchObject({
          writers: [writer.id], waitingReaders: [consumer.id], readers: [],
        })
        await expect(board.updateTask(worker, edit)).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
        await board.updateTask(lead, { taskId: writer.id, expectedRevision: writer.revision, action: 'edit', writes: [] })
        await expect(pending).resolves.toMatchObject({
          id: consumer.id, revision: consumer.revision + 1, reads: [left], writes: [right],
        })
        expect(ctx.subagents.capacityOf(lead).running).toBe(1)
        expect(durable(lead).waits).toEqual([])
        expect(board.listResources(lead).find(row => row.resource.path === left.path)).toMatchObject({
          writers: [], waitingReaders: [], readers: [consumer.id], version: 0,
        })
      } finally {
        controller.abort()
        await Promise.allSettled([pending])
        await started.dispose()
      }
    })

    it('resumes both waiting readers of the same output before admitting the next writer', async () => {
      const { ctx, lead } = await setup(['hang', 'hang'])
      const board = ctx.agentTeams
      const producer = await claimWriter(board, lead, left)
      const first = await spawn(ctx, lead, 'reader by version')
      const second = await spawn(ctx, lead, 'reader by producer')
      const a = await waitRunning(ctx, first.childId)
      const b = await waitRunning(ctx, second.childId)
      const one = await claimWriter(board, a, right)
      const two = await claimWriter(board, b, { ...right, path: 'src/other' })
      const controller = new AbortController()
      const options = { action: 'edit', waitForResources: true } as const
      const reads = [
        board.updateTask(a, { ...options, taskId: one.id, expectedRevision: one.revision,
          reads: [{ ...left, version: 1 }] }, controller.signal),
        board.updateTask(b, { ...options, taskId: two.id, expectedRevision: two.revision,
          reads: [{ ...left, producer: producer.id }] }, controller.signal),
      ] as const
      try {
        await vi.waitFor(() => { expect(ctx.subagents.capacityOf(lead).running).toBe(0) })
        await board.recordWrites(lead, [{ resource: left }])
        const next = await board.createTask(lead, { subject: 'replace', description: 'write', writes: [left] })
        expect(durable(lead).waits).toHaveLength(2)
        expect(ctx.subagents.capacityOf(lead).running).toBe(0)
        await board.updateTask(lead, { taskId: producer.id, expectedRevision: producer.revision, action: 'complete' })
        const [byVersion, byProducer] = await Promise.all(reads)
        expect(ctx.subagents.capacityOf(lead).running).toBe(2)
        expect(durable(lead).waits).toEqual([])
        expect(board.getTask(lead, next.id).resourceBlockedBy).toEqual([one.id, two.id])
        await board.updateTask(a, { taskId: one.id, expectedRevision: byVersion.revision, action: 'complete' })
        expect(board.getTask(lead, next.id).resourceBlockedBy).toEqual([two.id])
        await board.updateTask(b, { taskId: two.id, expectedRevision: byProducer.revision, action: 'complete' })
        expect(board.getTask(lead, next.id).ready).toBe(true)
      } finally {
        controller.abort()
        await Promise.allSettled(reads)
        await first.dispose()
        await second.dispose()
      }
    })

    it('cancels a suspended write without changing versions and reclaims capacity on the next operation', async () => {
      const { ctx, lead } = await setup(['hang'])
      const board = ctx.agentTeams
      await claimWriter(board, lead, left)
      const started = await spawn(ctx, lead, 'cancelled writer')
      const worker = await waitRunning(ctx, started.childId)
      const task = await claimWriter(board, worker, right)
      const controller = new AbortController()
      const edit = { taskId: task.id, action: 'edit', expectedRevision: task.revision, waitForResources: true } as const
      const pending = board.updateTask(worker, { ...edit, writes: [right, left] }, controller.signal)
      try {
        await vi.waitFor(() => { expect(ctx.subagents.capacityOf(lead).running).toBe(0) })
        expect(board.getTask(lead, task.id).suspended).toBe(true)
        controller.abort()
        await expect(pending).rejects.toBe(controller.signal.reason)
        expect(durable(lead).waits).toEqual([])
        expect(board.getTask(lead, task.id)).toMatchObject({ ownerId: worker.id, writes: [right], status: 'in_progress' })
        const { revision } = board.getTask(lead, task.id)
        await board.updateTask(worker, { ...edit, expectedRevision: revision, writes: [right] }, SIGNAL)
        expect(ctx.subagents.capacityOf(lead).running).toBe(1)
        expect(board.listResources(lead)).toMatchObject([
          { version: 0, waitingWriters: [] }, { version: 0, waitingWriters: [] },
        ])
        expect(lead.session.ownEvents().filter(event => event.type === 'team/resource-write')).toEqual([])
      } finally {
        controller.abort()
        await Promise.allSettled([pending])
        await started.dispose()
      }
    })

    it('lets the Lead break a cycle by releasing a suspended assignment and rejecting its stale request', async () => {
      const { ctx, lead } = await setup(['hang', 'hang'])
      const board = ctx.agentTeams
      const alpha = await spawn(ctx, lead, 'alpha writer')
      const beta = await spawn(ctx, lead, 'beta writer')
      const a = await waitRunning(ctx, alpha.childId)
      const b = await waitRunning(ctx, beta.childId)
      const first = await claimWriter(board, a, left)
      const second = await claimWriter(board, b, right)
      vi.spyOn(lead, 'steer').mockImplementation(() => undefined)
      const controller = new AbortController()
      const edit = { action: 'edit', waitForResources: true, writes: [left, right] } as const
      const takeRight = board.updateTask(a, { ...edit, taskId: first.id, expectedRevision: first.revision }, controller.signal)
      const takeLeft = board.updateTask(b, { ...edit, taskId: second.id, expectedRevision: second.revision }, controller.signal)
      const settled = Promise.allSettled([takeRight, takeLeft])
      try {
        await vi.waitFor(() => { expect(ctx.subagents.capacityOf(lead).running).toBe(0) })
        expect(board.graph(lead).summary.cycles).toBe(1)
        expect((await board.wait(lead, SIGNAL)).event).toMatchObject({ kind: 'resource_cycle', taskIds: [first.id, second.id] })
        await board.updateTask(lead, { taskId: second.id, action: 'release', expectedRevision: second.revision })
        await expect(takeLeft).rejects.toMatchObject({ code: 'TEAM_TASK_STALE_REVISION' })
        await expect(takeRight).resolves.toMatchObject({ id: first.id, writes: [left, right] })
        expect(board.graph(lead).summary.cycles).toBe(0)
        expect(durable(lead).waits).toEqual([])
        const released = board.getTask(lead, second.id)
        expect(released).toMatchObject({ status: 'pending', writes: [right], resourceBlockedBy: [first.id] })
        expect(released.ownerId).toBeUndefined()
        expect(ctx.subagents.capacityOf(lead).running).toBe(2)
      } finally {
        controller.abort()
        await settled
        await Promise.all([alpha.dispose(), beta.dispose()])
      }
    })

    it('records an undeclared write without changing declarations, creating a wait or taking another writer’s grant', async () => {
      const { ctx, lead } = await setup([])
      const board = ctx.agentTeams
      const worker = await resident(ctx, lead, 'observer')
      const holder = await claimWriter(board, lead, left)
      const other = await claimWriter(board, worker, right)
      await board.recordWrites(worker, [{ resource: left }])
      expect(board.getTask(lead, other.id)).toMatchObject({ revision: other.revision, reads: [], writes: [right] })
      expect(board.getTask(lead, holder.id)).toMatchObject({ revision: holder.revision, writes: [left] })
      expect(board.listResources(lead).find(row => row.resource.path === left.path)).toMatchObject({
        version: 1, lastWriterTaskId: other.id, writers: [holder.id], waitingWriters: [],
      })
      expect(lead.session.ownEvents().some(e => e.type === 'team/resource-wait')).toBe(false)
    })

    it('ignores unassigned writes and attributes a patch spanning assignments in commit order', async () => {
      const { ctx, lead } = await setup([])
      const board = ctx.agentTeams
      await board.recordWrites(lead, [{ resource: left }])
      expect(board.listResources(lead)).toEqual([])
      const one = await claimWriter(board, lead, left)
      const two = await claimWriter(board, lead, right)
      await board.recordWrites(lead, [
        { resource: left }, { resource: right }, { resource: { ...left, path: 'src/ambiguous' } }, { resource: left, deleted: true },
      ])
      const rows = board.listResources(lead)
      expect(rows.find(row => row.resource.path === 'src')).toMatchObject({
        version: 3, lastWriterTaskId: one.id, previousWriterTaskId: two.id,
      })
      expect(rows.find(row => row.resource.path === left.path)).toMatchObject({ version: 2, deleted: true })
      expect(rows.find(row => row.resource.path === 'src/ambiguous')).toBeUndefined()
      expect(lead.session.ownEvents().flatMap(e => e.type === 'team/resource-write' ? [e.data.taskId] : []))
        .toEqual([one.id, two.id, one.id])
    })

    it('checks an explicitly changed selector on a previously granted path and records only successful writes', async () => {
      const { ctx, lead } = await setup([])
      const board = ctx.agentTeams
      const task = await claimWriter(board, lead, { ...left, type: 'directory', path: 'src' })
      await board.recordWrites(lead, [{ resource: left }])
      expect(board.getTask(lead, task.id).products?.filter(p => p.resource.type === 'file')).toEqual([
        { resource: left, version: 1 },
      ])
      await board.updateTask(lead, { taskId: task.id, expectedRevision: task.revision, action: 'complete' })
      const reader = await board.createTask(lead, { subject: 'Read', description: 'Read the latest output', reads: [left] })
      const claimed = await board.updateTask(lead, { taskId: reader.id, expectedRevision: reader.revision, action: 'claim' })
      const edit = { taskId: reader.id, action: 'edit', expectedRevision: claimed.revision } as const
      await expect(board.updateTask(lead, { ...edit, reads: [{ ...left, version: 0 }] }))
        .rejects.toMatchObject({ code: 'TEAM_RESOURCE_VERSION_UNAVAILABLE' })
      const input = { ...left, producer: task.id }
      const changed = await board.updateTask(lead, { ...edit, reads: [input] })
      expect(changed).toMatchObject({ id: reader.id, reads: [input] })
    })

    it('counts each committed write once and rejects a manual claim for an overwritten version', async () => {
      const { ctx, lead } = await setup([])
      const board = ctx.agentTeams
      const first = await claimWriter(board, lead, left)
      const writes = [{ resource: left }, { resource: left }]
      await board.recordWrites(lead, writes)
      const current = () => board.listResources(lead).find(row => row.resource.path === left.path)
      expect(current()).toMatchObject({ version: 2, lastWriterTaskId: first.id, previousWriterTaskId: first.id })
      await board.updateTask(lead, { taskId: first.id, expectedRevision: first.revision, action: 'complete' })
      const second = await claimWriter(board, lead, left)
      await board.recordWrites(lead, [{ resource: left }])
      await board.updateTask(lead, { taskId: second.id, expectedRevision: second.revision, action: 'complete' })
      expect(current()).toMatchObject({ version: 3, lastWriterTaskId: second.id, previousWriterTaskId: first.id, writers: [] })
      expect(lead.session.ownEvents().flatMap(event => event.type === 'team/resource-write' ? [event.data.writes] : []))
        .toEqual([[{ resource: left, version: 1 }, { resource: left, version: 2 }], [{ resource: left, version: 3 }]])
      const stale = await board.createTask(lead, {
        subject: 'old input', description: 'consume v2', reads: [{ ...left, version: 2 }],
      })
      expect(stale).toMatchObject({ ready: false, versionIssues: [{ version: 3, reason: 'superseded' }] })
      await expect(board.updateTask(lead, { taskId: stale.id, action: 'claim', expectedRevision: stale.revision }))
        .rejects.toMatchObject({ code: 'TEAM_RESOURCE_VERSION_UNAVAILABLE' })
      expect(board.getTask(lead, stale.id)).toMatchObject({ status: 'pending', revision: stale.revision })
    })
  })

  it('uses workspace path identity for reads, dynamic edits and graph queries', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    const file = { ...left, path: 'src/file.ts' }
    const native = { ...left, path: process.platform === 'win32' ? '.\\SRC\\File.ts' : './src/file.ts' }
    const consumer = await board.createTask(lead, { subject: 'consume', description: 'read', reads: [native] })
    const producer = await board.createTask(lead, { subject: 'produce', description: 'write', writes: [file] })
    expect(board.graph(lead, { resource: native }).edges).toEqual([
      expect.objectContaining({ from: producer.id, to: consumer.id, resource: 'path:src/file.ts' }),
    ])
    await board.updateTask(lead, { taskId: producer.id, expectedRevision: 1, action: 'claim' })
    await board.updateTask(lead, { taskId: producer.id, expectedRevision: 2, action: 'edit', writes: [native, file] })
    expect(board.listResources(lead)).toMatchObject([{ writers: [producer.id], waitingReaders: [consumer.id] }])
    expect(board.getTask(lead, consumer.id).resourceBlockedBy).toEqual([producer.id])
  })

  it('releases only the changed read and admits the writer after the last reader lets go', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    const a = await resident(ctx, lead, 'alpha')
    const b = await resident(ctx, lead, 'beta')
    const one = await board.createTask(a, { subject: 'A', description: 'A', reads: [left] })
    const two = await board.createTask(b, { subject: 'B', description: 'B', reads: [right] })
    await board.updateTask(a, { taskId: one.id, expectedRevision: 1, action: 'claim' })
    await board.updateTask(b, { taskId: two.id, expectedRevision: 1, action: 'claim' })
    await board.updateTask(a, { taskId: one.id, expectedRevision: 2, action: 'edit', reads: [left, right] })
    const write = await board.createTask(lead, { subject: 'W', description: 'W', writes: [right] })
    expect(write.resourceBlockedBy).toEqual([one.id, two.id])
    expect(board.graph(a, { resource: right }).edges).toHaveLength(2)
    await board.updateTask(a, { taskId: one.id, expectedRevision: 3, action: 'edit', reads: [left] })
    expect(board.getTask(lead, write.id).resourceBlockedBy).toEqual([two.id])
    expect(board.listResources(b).find(row => row.resource.path === left.path)?.readers).toEqual([one.id])
    await board.updateTask(b, { taskId: two.id, expectedRevision: 2, action: 'edit', reads: [] })
    expect(board.getTask(lead, write.id).ready).toBe(true)
    expect(board.graph(a, { resource: right }).edges).toEqual([])
    expect(board.listTasks(lead).map(t => t.status)).toEqual(['in_progress', 'in_progress', 'pending'])
  })

  it('returns newly discovered producer dependencies to the queue with a handoff', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    const worker = await resident(ctx, lead, 'assemble')
    const consumer = await board.createTask(worker, { subject: 'consumer', description: 'assemble', writes: [right] })
    await board.updateTask(worker, { taskId: consumer.id, expectedRevision: 1, action: 'claim' })
    const producer = await board.createTask(worker, { subject: 'producer', description: 'generate', writes: [left] })
    const update = { taskId: consumer.id, expectedRevision: 2, reads: [left] }
    await expect(board.updateTask(worker, { ...update, action: 'edit' })).rejects.toMatchObject({ code: 'TEAM_RESOURCE_CONFLICT' })
    expect(board.getTask(worker, consumer.id)).toMatchObject({ reads: [], writes: [right], revision: 2 })
    expect(board.graph(worker).edges).toMatchObject([{ from: producer.id, to: consumer.id, reason: 'request' }])
    expect(board.listResources(lead).find(r => r.resource.path === left.path)?.waitingReaders).toEqual([consumer.id])
    await expect(board.updateTask(lead, { ...update, action: 'yield' })).rejects.toMatchObject({ code: 'TEAM_TASK_UNAUTHORIZED' })
    const pending = await board.updateTask(worker, { ...update, action: 'yield', output: 'Need generated input' })
    expect(pending).toMatchObject({
      status: 'pending', reads: [left], writes: [right], resourceBlockedBy: [producer.id], blockedBy: [], revision: 3, ready: false,
    })
    expect(pending.ownerId).toBeUndefined()
    expect(board.graph(worker).edges).toMatchObject([{ reason: 'produce' }])
    expect(durable(lead).waits).toEqual([])
    await expect(board.updateTask(worker, { taskId: consumer.id, action: 'claim', expectedRevision: 3 }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    await board.updateTask(lead, { action: 'claim', taskId: producer.id, expectedRevision: 1 })
    await board.updateTask(lead, { action: 'complete', taskId: producer.id, expectedRevision: 2 })
    expect(board.getTask(worker, consumer.id)).toMatchObject({ ready: true, output: 'Need generated input' })
  })

  it('previews and applies only whole checked sets of pending revisions', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    const worker = await resident(ctx, lead, 'planner')
    const first = await board.createTask(worker, { subject: 'one', description: 'one', writes: [directory('src')] })
    const second = await board.createTask(worker, { subject: 'two', description: 'two', writes: [directory('src')] })
    const changes = [
      { taskId: first.id, expectedRevision: 1, writes: [left] },
      { taskId: second.id, expectedRevision: 1, writes: [right] },
    ]
    const before = durable(lead)
    expect(await board.planGraph(worker, { changes })).toMatchObject({
      applied: false, gainedReady: [second.id], before: { ready: 1 }, after: { ready: 2 },
    })
    await expect(board.planGraph(worker, { changes, apply: true })).rejects.toMatchObject({ code: 'TEAM_LEAD_REQUIRED' })
    await expect(board.planGraph(lead, { changes: [changes[0]!, { ...changes[1]!, expectedRevision: 9 }], apply: true }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_STALE_REVISION' })
    await expect(board.planGraph(lead, { changes: [changes[0]!, changes[0]!], apply: true }))
      .rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
    expect(durable(lead)).toEqual(before)
    expect(await board.planGraph(lead, { changes, apply: true })).toMatchObject({ applied: true, after: { ready: 2 } })
    expect(board.listTasks(worker).map(t => t.revision)).toEqual([2, 2])
    await board.updateTask(worker, { taskId: first.id, expectedRevision: 2, action: 'claim' })
    const live = [{ ...changes[0]!, expectedRevision: 3, writes: [right] }]
    expect(await board.planGraph(lead, { changes: live })).toMatchObject({ applied: false, after: { running: 0 } })
    await expect(board.planGraph(lead, { changes: live, apply: true })).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    expect(board.getTask(worker, first.id)).toMatchObject({ status: 'in_progress', writes: [left], revision: 3 })
  })

  it('previews a partial release while the owner continues working on its remaining outputs', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    const worker = await resident(ctx, lead, 'producer')
    const docs = { kind: 'path', type: 'directory', path: 'docs', version: 'current' } as const
    const holding = await board.createTask(worker, {
      subject: 'generate', description: 'generate both modules', reads: [docs], writes: [directory('src')],
    })
    await board.updateTask(worker, { taskId: holding.id, action: 'claim', expectedRevision: 1 })
    const released = await board.createTask(lead, { subject: 'read left', description: 'inspect', reads: [left] })
    const waiting = await board.createTask(lead, { subject: 'read right', description: 'inspect', reads: [right] })
    const other = await board.createTask(lead, {
      subject: 'publish', description: 'publish docs', writes: [{ ...left, path: 'docs/intro' }],
    })
    const before = durable(lead)
    const resources = board.listResources(lead)
    const narrower = {
      taskId: holding.id, expectedRevision: 2, writes: [right], reads: [{ ...docs, path: 'docs/api' }],
    }
    const result = await board.planGraph(lead, { changes: [{ ...narrower, keepRunning: true }] })
    expect(result).toMatchObject({
      applied: false, before: { pending: 3, running: 1, ready: 0 }, after: { pending: 3, running: 1, ready: 2 },
      gainedReady: [released.id, other.id], lostReady: [],
    })
    expect(await board.planGraph(worker, { changes: [{ ...narrower, keepRunning: false }] }))
      .toMatchObject({ after: { pending: 4, running: 0 } })
    expect(durable(lead)).toEqual(before)
    expect(board.listResources(lead)).toEqual(resources)
    expect(board.getTask(lead, released.id).ready).toBe(false)

    await board.updateTask(worker, { ...narrower, action: 'edit' })
    expect(board.graph(lead).summary).toEqual(result.after)
    expect(board.getTask(lead, holding.id)).toMatchObject({ status: 'in_progress', ownerId: worker.id, revision: 3 })
    expect(board.getTask(lead, waiting.id).resourceBlockedBy).toEqual([holding.id])
  })

  it('rejects retained scopes beyond the current grant, including denied requests and read version changes', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    const worker = await resident(ctx, lead, 'owner')
    const source = { ...left, path: 'input' }
    const denied = { ...left, path: 'generated' }
    const task = await board.createTask(worker, {
      subject: 'work', description: 'work', reads: [source, { ...right, version: 'current' }], writes: [left],
    })
    await board.updateTask(worker, { taskId: task.id, action: 'claim', expectedRevision: 1 })
    const producer = await board.createTask(lead, { subject: 'input', description: 'generate', writes: [denied] })
    const revision = { taskId: task.id, expectedRevision: 2 }
    await expect(board.updateTask(worker, { ...revision, action: 'edit', reads: [denied] }))
      .rejects.toMatchObject({ code: 'TEAM_RESOURCE_CONFLICT' })
    const before = durable(lead)
    const retained = { ...revision, keepRunning: true }
    const changes = [{ ...retained, writes: [] }]
    for (const fields of [
      { writes: [right] }, { writes: [{ ...left, type: 'directory' as const }] },
      { writes: [{ ...left, path: 'src/left/new' }] }, { writes: [], reads: [left] },
      { reads: [denied] }, { reads: [right] }, { reads: [{ ...source, version: 'current' as const }] },
    ]) {
      await expect(board.planGraph(worker, { changes: [{ ...retained, ...fields }] }))
        .rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
    }
    await expect(board.planGraph(worker, { changes, apply: true })).rejects.toMatchObject({ code: 'TEAM_LEAD_REQUIRED' })
    await expect(board.planGraph(lead, { changes, apply: true })).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    await expect(board.planGraph(lead, { changes: [{ ...retained, expectedRevision: 1, writes: [] }] }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_STALE_REVISION' })
    await expect(board.planGraph(lead, { changes: [{ taskId: producer.id, expectedRevision: 1, writes: [], keepRunning: true }] }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    expect(durable(lead)).toEqual(before)
  })

  it('reports a loop created by a later pending edit while a worker is waiting', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    const worker = await resident(ctx, lead, 'worker')
    const active = await board.createTask(worker, { subject: 'A', description: 'A', writes: [left] })
    await board.updateTask(worker, { taskId: active.id, action: 'claim', expectedRevision: 1 })
    const producer = await board.createTask(lead, { subject: 'B', description: 'B', writes: [right] })
    const notice = vi.spyOn(lead, 'steer').mockImplementation(() => undefined)
    await expect(board.updateTask(worker, { taskId: active.id, action: 'edit', expectedRevision: 2, reads: [right] }))
      .rejects.toMatchObject({ code: 'TEAM_RESOURCE_CONFLICT' })
    expect(notice).not.toHaveBeenCalled()
    const edit = { taskId: producer.id, action: 'edit', reads: [left] } as const
    await board.updateTask(lead, { ...edit, expectedRevision: 1 })
    await board.updateTask(lead, { ...edit, expectedRevision: 2, description: 'more details' })
    expect(notice).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(notice.mock.calls)).toContain('team_schedule_wait')
    expect((await board.wait(lead, SIGNAL)).event).toMatchObject({ kind: 'resource_cycle', sequence: 1 })
    await board.updateTask(lead, { ...edit, expectedRevision: 3, reads: [] })
    expect(board.graph(lead).summary.cycles).toBe(0)
    await board.updateTask(lead, { ...edit, expectedRevision: 4 })
    expect(notice).toHaveBeenCalledTimes(2)
    expect((await board.wait(lead, SIGNAL)).event).toMatchObject({ kind: 'resource_cycle', sequence: 2 })
    await expect(board.wait(lead, SIGNAL)).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
  })

  it('alerts the Lead once when two readers try to upgrade and clears the loop after a withdrawal', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    const alpha = await resident(ctx, lead, 'alpha')
    const beta = await resident(ctx, lead, 'beta')
    const claim = async (worker: Agent) => {
      const task = await board.createTask(worker, { subject: 'read', description: 'read', reads: [left] })
      await board.updateTask(worker, { taskId: task.id, action: 'claim', expectedRevision: 1 })
      return { taskId: task.id, action: 'edit', expectedRevision: 2, writes: [left] } as const
    }
    const a = await claim(alpha)
    const b = await claim(beta)
    const notice = vi.spyOn(lead, 'steer')
    await expect(board.updateTask(alpha, a)).rejects.toMatchObject({ code: 'TEAM_RESOURCE_CONFLICT' })
    expect(notice).not.toHaveBeenCalled()
    await expect(board.updateTask(beta, b)).rejects.toMatchObject({ code: 'TEAM_RESOURCE_CONFLICT' })
    await expect(board.updateTask(beta, b)).rejects.toMatchObject({ code: 'TEAM_RESOURCE_CONFLICT' })
    expect(notice).toHaveBeenCalledTimes(1)
    expect(board.graph(lead).summary.cycles).toBe(1)
    await board.updateTask(beta, { ...b, reads: [], writes: [] })
    expect(board.graph(lead).summary.cycles).toBe(0)
    await board.updateTask(alpha, a)
    expect(board.listResources(lead)[0]).toMatchObject({ writers: [a.taskId], readers: [], waitingWriters: [] })
  })

  it('reports inferred cycles to the Lead and refills a slot after changing one read version', async () => {
    const { ctx, lead } = await setup(['hang'])
    const board = ctx.agentTeams
    const a = await board.createTask(lead, { subject: 'a', description: 'a', reads: [right], writes: [left] })
    const b = await board.createTask(lead, { subject: 'b', description: 'b', reads: [left], writes: [right] })
    await board.schedule(lead, 'start')
    await vi.waitFor(async () => {
      const status = await board.schedule(lead, 'status')
      expect(status).toMatchObject({ status: 'blocked', running: 0 })
      expect(status.reason).toContain('Resource cycle')
    })
    const unchanged = [{ taskId: a.id, expectedRevision: 1, reads: [right] }]
    await expect(board.planGraph(lead, { changes: unchanged, apply: true })).rejects.toMatchObject({ code: 'TEAM_TASK_DEPENDENCY_CYCLE' })
    const changes = [{ taskId: a.id, expectedRevision: 1, reads: [{ ...right, version: 'current' as const }] }]
    expect(await board.planGraph(lead, { changes, apply: true })).toMatchObject({ before: { cycles: 1 }, after: { cycles: 0 } })
    await vi.waitFor(() => { expect(board.getTask(lead, a.id).status).toBe('in_progress') })
    expect(board.getTask(lead, b.id)).toMatchObject({ status: 'pending', resourceBlockedBy: [a.id] })
    await board.schedule(lead, 'pause')
  })
})

describe('Team worker updates', () => {
  it('returns a paused assignment to the queue with its output and releases all grants', async () => {
    const { ctx, lead } = await setup([])
    const worker = await resident(ctx, lead, 'discoverer')
    const board = ctx.agentTeams
    const task = await board.createTask(lead, { subject: 'work', description: 'work', phase: 'Build', writes: [directory('src')] })
    await board.updateTask(worker, { action: 'claim', taskId: task.id, expectedRevision: 1 })
    const dep = await board.createTask(worker, {
      subject: 'prep', description: 'prep', parentTaskId: task.id, writes: [directory('src/a')],
    })
    expect(dep.phase).toBe('Build')
    const change = {
      action: 'set_dependencies', taskId: task.id, expectedRevision: 2, blockedBy: [dep.id], output: 'partial work',
    } as const
    await expect(board.updateTask(lead, change)).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    const yielded = await board.updateTask(worker, change)
    expect(yielded).toMatchObject({ status: 'pending', ready: false, revision: 3, output: 'partial work' })
    expect(yielded.ownerId).toBeUndefined()
    expect(board.getTask(lead, dep.id).ready).toBe(true)
    await board.updateTask(lead, { action: 'claim', taskId: dep.id, expectedRevision: 1 })
    await board.updateTask(lead, { action: 'complete', taskId: dep.id, expectedRevision: 2, output: 'prepared' })
    expect(board.getTask(worker, task.id)).toMatchObject({ ready: true, output: 'partial work' })
    await board.updateTask(worker, { action: 'claim', taskId: task.id, expectedRevision: 3 })
    await board.updateTask(worker, { action: 'edit', taskId: task.id, expectedRevision: 4, output: 'nearly done' })
    await board.updateTask(worker, { action: 'complete', taskId: task.id, expectedRevision: 5, output: 'done' })
    expect(durable(lead).tasks.map(item => item.output)).toEqual(['done', 'prepared'])
  })

  it('escalates an unresolved wait once and rejects stale help requests after the holder releases', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    const worker = await resident(ctx, lead, 'requester')
    const a = await board.createTask(lead, { subject: 'a', description: 'a', writes: [directory('src/a')] })
    const b = await board.createTask(lead, { subject: 'b', description: 'b', writes: [directory('src/b')] })
    await board.updateTask(worker, { action: 'claim', taskId: a.id, expectedRevision: 1 })
    await board.updateTask(lead, { action: 'claim', taskId: b.id, expectedRevision: 1 })
    const notice = vi.spyOn(lead, 'steer').mockImplementation(() => undefined)
    const edit = { taskId: a.id, action: 'edit', expectedRevision: 2, writes: [directory('src')] } as const
    await expect(board.updateTask(worker, edit)).rejects.toMatchObject({ code: 'TEAM_RESOURCE_CONFLICT' })
    expect(notice).not.toHaveBeenCalled()
    const help = { taskId: a.id, action: 'escalate', description: 'unable to split', expectedRevision: 2 } as const
    await expect(board.updateTask(lead, help)).rejects.toMatchObject({ code: 'TEAM_TASK_UNAUTHORIZED' })
    await expect(board.updateTask(worker, help)).resolves.toMatchObject({ revision: 2, conflicts: [{ taskId: b.id }] })
    await board.updateTask(worker, help)
    expect(notice).toHaveBeenCalledTimes(1)
    await board.updateTask(lead, { action: 'complete', taskId: b.id, expectedRevision: 2 })
    await expect(board.wait(lead, SIGNAL)).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    await expect(board.updateTask(worker, help)).rejects.toMatchObject({ code: 'TEAM_TASK_INVALID_TRANSITION' })
    const granted = await board.updateTask(worker, edit)
    expect(granted.conflicts).toBeUndefined()
    expect(granted.writes).toEqual([directory('src')])
  })
})

describe('Team automatic dispatch', () => {
  it('reports a recovered wait with no live worker for the Lead to release', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    const teamId = brandString<TeamId>(lead.id)
    const taskId = brandString<TeamTaskId>('task-1')
    lead.session.append('team/task', { version: 3, teamId, task: {
      id: taskId, revision: 1, subject: 'Restored', description: 'Work before shutdown', status: 'in_progress',
      blockedBy: [], ownerId: brandString<SessionId>('former-worker'), writeScopes: [],
    } })
    lead.session.append('team/resource-wait', { teamId, request: {
      taskId, revision: 1, reads: [{ kind: 'path', type: 'file', path: 'out' }], writes: [], suspended: true,
    } })
    await ctx.sessions.flush(lead.session)
    await board.schedule(lead, 'resume')
    await vi.waitFor(async () => { expect((await board.schedule(lead, 'status')).status).toBe('blocked') })
    expect((await board.wait(lead, SIGNAL)).event?.kind).toBe('schedule_blocked')
    await board.schedule(lead, 'pause')
    await board.updateTask(lead, { action: 'release', taskId, expectedRevision: 1 })
    expect(board.getTask(lead, taskId)).toMatchObject({ ready: true, status: 'pending' })
    expect(durable(lead).waits).toEqual([])
  })

  it('re-arms a denied edit after a suppressed trigger or a pause and keeps the current blockers', async () => {
    const { ctx, lead } = await setup(['hang', 'hang', 'hang'], { resourceReviewBudgetMs: 0 })
    const board = ctx.agentTeams
    const add = (subject: string) => board.createTask(lead, {
      subject, description: subject, writes: [directory('src/' + subject)],
    })
    const [a, b, c] = await Promise.all([add('a'), add('b'), add('c')])
    await board.schedule(lead, 'start')
    await vi.waitFor(() => { expect(board.listTasks(lead).every(task => task.status === 'in_progress')).toBe(true) })
    const task = board.getTask(lead, a.id)
    const worker = await waitRunning(ctx, task.ownerId!)
    const target = { taskId: a.id, expectedRevision: task.revision }
    await expect(board.updateTask(worker, { ...target, action: 'edit', writes: [directory('src')] }))
      .rejects.toMatchObject({ code: 'TEAM_RESOURCE_CONFLICT' })
    const help = () => board.updateTask(worker, { ...target, action: 'escalate', description: 'owners cannot yield' })
    const suppress = board.leadPolicies.registerTrigger('worker_escalation', { matches: () => false })
    await help()
    suppress()
    await help()
    await help()
    await board.schedule(lead, 'pause')
    expect((await board.wait(lead, SIGNAL)).event).toMatchObject({ kind: 'schedule_paused', sequence: 2 })
    await board.schedule(lead, 'resume')
    await help()
    const second = board.getTask(lead, b.id)
    await board.updateTask(await waitRunning(ctx, second.ownerId!), { taskId: b.id, action: 'complete', expectedRevision: second.revision })
    expect((await board.wait(lead, SIGNAL)).event).toMatchObject({
      kind: 'worker_escalation', sequence: 3, taskId: a.id, conflicts: [{ taskId: c.id }],
    })
    await board.schedule(lead, 'pause')
  })

  it('isolates a throwing trigger from a committed cycle and keeps the original evidence', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    const warn = vi.spyOn(ctx.logger, 'warn')
    const remove = board.leadPolicies.registerTrigger('resource_cycle', {
      matches({ taskIds }) {
        taskIds.splice(0)
        throw new Error('bad trigger')
      },
    })
    const edits = []
    for (const subject of ['a', 'b']) {
      const task = await board.createTask(lead, { subject, description: subject, reads: [{ kind: 'path', type: 'file', path: 'shared' }] })
      await board.updateTask(lead, { taskId: task.id, action: 'claim', expectedRevision: 1 })
      edits.push(task.id)
    }
    vi.spyOn(lead, 'steer').mockImplementation(() => undefined)
    for (const taskId of edits) {
      await expect(board.updateTask(lead, { taskId, action: 'edit', expectedRevision: 2, writes: [directory('shared')] }))
        .rejects.toMatchObject({ code: 'TEAM_RESOURCE_CONFLICT' })
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('resource_cycle'))
    expect((await board.wait(lead, SIGNAL)).event).toMatchObject({ kind: 'resource_cycle', taskIds: edits })
    remove()
  })

  it('publishes a new final review if an unrelated activation changes the acceptance revision', async () => {
    const { ctx, lead } = await setup(['hang'])
    const board = ctx.agentTeams
    const child = await ctx.subagents.startActivation({
      provider: 'spawn', label: 'unrelated', parent: lead, signal: SIGNAL, delivery: 'caller', prompt: content('other'),
    })
    await waitRunning(ctx, child.childId)
    await board.schedule(lead, 'start')
    const first = await board.wait(lead, SIGNAL)
    expect(first.event).toMatchObject({ kind: 'schedule_review', sequence: 1 })
    const next = board.wait(lead, SIGNAL)
    await child.dispose()
    const second = await next
    expect(second.event).toMatchObject({ kind: 'schedule_review', sequence: 2 })
    expect(second.revision).toBeGreaterThan(first.revision)
    await expect(board.schedule(lead, 'finish', first.revision)).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    expect((await board.schedule(lead, 'finish', second.revision)).status).toBe('finished')
  })

  it.each(['pause', 'finish'] as const)('releases the waiting Lead on an unconfirmed %s', async (action) => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    await board.schedule(lead, 'start')
    const { revision } = await board.wait(lead, SIGNAL)
    const waiting = board.wait(lead, SIGNAL)
    const save = vi.spyOn(ctx.sessions, 'flush')
    if (action === 'pause') save.mockResolvedValueOnce(false)
    else save.mockRejectedValueOnce(new Error('storage unavailable'))
    await expect(board.schedule(lead, action, revision)).rejects.toMatchObject({ code: 'TEAM_SCHEDULE_UNCONFIRMED' })
    const result = await waiting
    expect(result).toMatchObject({ status: 'paused', event: { kind: 'schedule_paused' } })
    expect(result.event).toHaveProperty('reason', expect.stringContaining('unconfirmed'))
    await board.schedule(lead, 'resume')
    expect((await board.wait(lead, SIGNAL)).event?.kind).toBe('schedule_review')
  })

  it('delivers completed milestones before the final review and requires its decision to finish', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    for (const phase of ['build', 'check']) {
      const task = await board.createTask(lead, { phase, subject: phase, description: phase })
      await board.updateTask(lead, { taskId: task.id, action: 'claim', expectedRevision: 1 })
      await board.updateTask(lead, { taskId: task.id, action: 'complete', expectedRevision: 2 })
    }
    const steer = vi.spyOn(lead, 'steer')
    await board.schedule(lead, 'start', undefined, 'Ship', ['build', 'check'])
    await vi.waitFor(() => { expect(durable(lead).schedule?.status).toBe('review') })
    const revision = durable(lead).schedule!.revision
    const finish = () => board.schedule(lead, 'finish', revision)
    await expect(finish()).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    const interrupted = new AbortController()
    const first = board.wait(lead, interrupted.signal)
    interrupted.abort(new Error('stop this wait'))
    await expect(first).rejects.toThrow('stop this wait')
    lead.inject(createUserMessage({ content: content('urgent input'), source: { kind: 'user' } }))
    expect(await board.wait(lead, SIGNAL)).toEqual({ inputPending: true, status: 'review', revision })
    lead.inbox.clear()
    expect(await board.wait(lead, SIGNAL)).toMatchObject({
      inputPending: false, event: { kind: 'milestone_completed', milestone: 'build', sequence: 1 },
    })
    await expect(finish()).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    const override = board.leadPolicies.registerStrategy('milestone_completed', {
      decide: ({ milestone }) => ({ action: 'Check ' + milestone, tools: ['team_task_list'] }),
    })
    expect(await board.wait(lead, SIGNAL)).toMatchObject({
      event: { kind: 'milestone_completed', milestone: 'check', sequence: 2 },
      strategy: { action: 'Check check', tools: ['team_task_list'] },
    })
    override()
    expect(await board.wait(lead, SIGNAL)).toMatchObject({ revision, event: { kind: 'schedule_review', sequence: 3 } })
    await expect(finish()).resolves.toMatchObject({ status: 'finished' })
    expect(steer).not.toHaveBeenCalled()
  })

  it('blocks concurrent waits, lets a strategy retry its head and restores a disposed policy', async () => {
    const { ctx, lead } = await setup(['hang'])
    const board = ctx.agentTeams
    await board.createTask(lead, { subject: 'first', description: 'first', writes: [directory('src')] })
    await board.createTask(lead, { subject: 'second', description: 'second', writes: [directory('src')] })
    await board.schedule(lead, 'start')
    const waiting = board.wait(lead, SIGNAL)
    await expect(board.wait(lead, SIGNAL)).rejects.toMatchObject({ code: 'TEAM_WAIT_IN_PROGRESS' })
    const failing = board.leadPolicies.registerStrategy('write_hotspot', {
      decide(event) {
        event.writers.length = 0
        throw new Error('strategy unavailable')
      },
    })
    const rule = { matches: ({ writers }: { writers: TeamTaskId[] }) => writers.length >= 2 }
    const remove = board.leadPolicies.registerTrigger('write_hotspot', rule)
    expect(() => board.leadPolicies.registerTrigger('write_hotspot', rule)).toThrow('already registered')
    await expect(waiting).rejects.toMatchObject({ code: 'TEAM_STRATEGY_FAILED' })
    failing()
    const first = await board.wait(lead, SIGNAL)
    expect(first).toMatchObject({
      inputPending: false, event: { kind: 'write_hotspot', sequence: 1, resource: 'path:src', writers: ['task-1', 'task-2'] },
    })
    expect(first.strategy?.tools).toContain('team_graph_plan')
    remove()
    await board.schedule(lead, 'resume')
    const next = board.wait(lead, SIGNAL)
    const restore = board.leadPolicies.registerTrigger('write_hotspot', rule)
    remove()
    await expect(next).resolves.toMatchObject({ event: { kind: 'write_hotspot', sequence: 2 } })
    restore()
    await board.schedule(lead, 'pause')
  })

  it('withdraws a queued timed decision when the current wait no longer meets the rule', async () => {
    const { ctx, lead } = await setup(['hang'])
    const board = ctx.agentTeams
    const file = { kind: 'path', type: 'file', path: 'publish.ts' } as const
    const producer = await board.createTask(lead, { subject: 'publish', description: 'publish', writes: [file] })
    const read = (subject: string) => board.createTask(lead, { subject, description: subject, reads: [file] })
    await read('lint')
    const test = await read('test')
    const dispose = board.leadPolicies.registerTrigger('resource_hold_review', {
      delay: ({ hold }) => hold.waiting >= 2 ? 0 : undefined,
    })
    const hold = () => board.graph(lead, { taskId: producer.id }).tasks.find(t => t.id === producer.id)?.hold
    await board.schedule(lead, 'start')
    await vi.waitFor(() => { expect(hold()).toMatchObject({ waiting: 2, reviewed: true }) })
    await board.updateTask(lead, { taskId: test.id, action: 'delete', expectedRevision: 1 })
    await vi.waitFor(() => { expect(hold()).toMatchObject({ waiting: 1, reviewed: false }) })
    await read('package')
    expect((await board.wait(lead, SIGNAL)).event).toMatchObject({
      kind: 'resource_hold_review', sequence: 2, taskId: producer.id, hold: { waiting: 2 },
    })
    dispose()
    await board.schedule(lead, 'pause')
  })

  it('skips resolved hotspots and refreshes queued evidence without changing its sequence', async () => {
    const { ctx, lead } = await setup(['hang', 'hang'], { writeHotspotThreshold: 2 })
    const board = ctx.agentTeams
    const info = vi.spyOn(ctx.logger, 'info')
    const publications = () => info.mock.calls.filter(([line]) => typeof line === 'string' && line.startsWith('team/lead-event '))
    const writer = (subject: string) => board.createTask(lead, { subject, description: subject, writes: [directory(subject)] })
    await writer('a')
    const pending = await writer('a')
    await board.schedule(lead, 'start')
    await vi.waitFor(() => { expect(publications()).toHaveLength(1) })
    const b1 = await writer('b')
    const b2 = await writer('b')
    await vi.waitFor(() => { expect(publications()).toHaveLength(2) })
    const b3 = await writer('b')
    await board.updateTask(lead, { taskId: pending.id, action: 'delete', expectedRevision: 1 })
    expect((await board.wait(lead, SIGNAL)).event).toEqual({
      kind: 'write_hotspot', sequence: 2, resource: 'path:b', writers: [b1.id, b2.id, b3.id],
    })
    expect(publications()).toHaveLength(2)
    await board.schedule(lead, 'pause')
  })

  it('presents a custom timed decision only when its trigger sees a real wait', async () => {
    const { ctx, lead } = await setup(['hang'])
    const board = ctx.agentTeams
    const file = { kind: 'path', type: 'file', path: 'module.ts' } as const
    const producer = await board.createTask(lead, { subject: 'publish', description: 'publish', writes: [file] })
    const policy = await ctx.plugin({
      inject: ['agentTeams'],
      apply(scope: Context) {
        scope.effect(() => scope.agentTeams.leadPolicies.registerTrigger('resource_hold_review', {
          delay: ({ hold }) => hold.waiting >= 2 ? 0 : undefined,
        }))
        scope.effect(() => scope.agentTeams.leadPolicies.registerStrategy('resource_hold_review', {
          decide: ({ hold, taskId }) => ({ action: 'Coordinate ' + taskId + ' on ' + hold.resource, tools: ['send_message'] }),
        }))
      },
    })
    await board.schedule(lead, 'start')
    await vi.waitFor(() => { expect(board.getTask(lead, producer.id).status).toBe('in_progress') })
    const wait = board.wait(lead, SIGNAL)
    for (const subject of ['test', 'lint']) await board.createTask(lead, { subject, description: subject, reads: [file] })
    await expect(wait).resolves.toMatchObject({
      event: { sequence: 1, kind: 'resource_hold_review', hold: { waiting: 2 } },
      strategy: { action: 'Coordinate task-1 on path:module.ts', tools: ['send_message'] },
    })
    await policy.dispose()
    const dispose = board.leadPolicies.registerTrigger('resource_hold_review', { delay: () => undefined })
    dispose()
    const next = board.wait(lead, SIGNAL)
    await board.schedule(lead, 'pause')
    expect((await next).event).toMatchObject({ kind: 'schedule_paused', sequence: 2 })
  })

  it('waits through worker progress and wakes once when a milestone completes', async () => {
    const { ctx, lead } = await setup(['hang', 'hang', 'hang'])
    const board = ctx.agentTeams
    const tasks = await Promise.all(['a', 'b', 'c'].map(subject => board.createTask(lead, {
      subject, description: subject, phase: subject === 'c' ? 'delivery' : 'design', reads: [], writes: [],
    })))
    await expect(board.schedule(lead, 'start', undefined, 'Ship', ['design', ' design ']))
      .rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
    await board.schedule(lead, 'start', undefined, 'Ship', ['design', 'delivery'])
    await vi.waitFor(() => { expect(board.listTasks(lead).every(t => t.status === 'in_progress')).toBe(true) })
    const child = await waitRunning(ctx, board.getTask(lead, tasks[0]!.id).ownerId!)
    expect(ctx.subagents.namesOf(child).self).toBe(board.getTask(lead, tasks[0]!.id).ownerName)
    expect(ctx.subagents.namesOf(child).self).toMatch(/^agent-\d+$/u)
    await expect(board.wait(child, SIGNAL)).rejects.toMatchObject({ code: 'TEAM_LEAD_REQUIRED' })
    const decision = vi.fn()
    const waiting = board.wait(lead, SIGNAL).then(decision)
    await board.updateTask(child, { taskId: tasks[0]!.id, expectedRevision: 3, action: 'complete' })
    await board.schedule(lead, 'resume', undefined, undefined, ['design: approved', 'delivery', 'acceptance'])
    expect(decision).not.toHaveBeenCalled()
    const second = await waitRunning(ctx, board.getTask(lead, tasks[1]!.id).ownerId!)
    await board.updateTask(second, { taskId: tasks[1]!.id, expectedRevision: 3, action: 'complete' })
    await waiting
    expect(decision).toHaveBeenCalledOnce()
    expect((await board.schedule(lead, 'status')).plan).toEqual(['design: approved', 'delivery', 'acceptance'])
    const paused = board.wait(lead, SIGNAL)
    await board.schedule(lead, 'pause')
    expect((await paused).status).toBe('paused')
  })

  it('releases decision waits on cancellation, incoming input and disable', async () => {
    const { ctx, lead } = await setup(['hang'])
    const board = ctx.agentTeams
    await expect(board.wait(lead, SIGNAL)).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    await board.createTask(lead, { subject: 'a', description: 'a', reads: [], writes: [] })
    await board.schedule(lead, 'start')
    const controller = new AbortController()
    const waiting = board.wait(lead, controller.signal)
    controller.abort(new Error('stop waiting'))
    await expect(waiting).rejects.toThrow('stop waiting')
    const disabled = board.wait(lead, SIGNAL)
    await board.setEnabled(lead, false)
    expect((await disabled).status).toBe('paused')
    await board.setEnabled(lead, true)
    await board.schedule(lead, 'resume')
    const interrupted = board.wait(lead, SIGNAL)
    lead.inject(createUserMessage({ content: content('change direction'), source: { kind: 'user' } }))
    expect((await interrupted).inputPending).toBe(true)
    expect((await board.wait(lead, SIGNAL)).inputPending).toBe(true)
    await board.schedule(lead, 'pause')
  })

  it('wakes the Lead once at the wait budget without polling or changing ownership', async () => {
    const { ctx, lead } = await setup(['hang'], { resourceReviewMinMs: 500, resourceReviewBudgetMs: 4000 })
    const board = ctx.agentTeams
    const path = { kind: 'path', type: 'file', path: 'output.ts' } as const
    const producer = await board.createTask(lead, { subject: 'output', description: 'generate', writes: [path] })
    await board.createTask(lead, { subject: 'read', description: 'inspect', reads: [path] })
    await board.createTask(lead, { subject: 'check', description: 'verify', reads: [path] })
    const steer = vi.spyOn(lead, 'steer').mockImplementation((message) => { lead.inject(message) })
    const info = vi.spyOn(ctx.logger, 'info')
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
    await board.schedule(lead, 'start')
    const hold = () => board.graph(lead, { taskId: producer.id }).tasks[0]!.hold
    await vi.waitFor(() => { expect(hold()?.waiting).toBe(2) })
    const grant = board.getTask(lead, producer.id)
    const waiting = board.wait(lead, SIGNAL)
    await vi.advanceTimersByTimeAsync(1999 - hold()!.oldestWaitMs)
    expect(hold()).toMatchObject({ waiterMs: 3998, reviewed: false })
    expect(steer).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await waiting).toMatchObject({
      status: 'running', inputPending: false,
      event: { sequence: 1, kind: 'resource_hold_review', taskId: producer.id, availableSlots: 49, unlocks: 2,
        hold: { resource: 'path:output.ts', waiting: 2, waiterMs: 4000, reviewed: true } },
      strategy: { tools: ['team_graph', 'team_graph_plan', 'send_message'] },
    })
    expect(hold()).toMatchObject({ waiterMs: 4000, reviewed: true })
    expect(board.getTask(lead, producer.id)).toEqual(grant)
    expect(info.mock.calls.filter(([line]) => typeof line === 'string' && line.startsWith('team/resource-review '))).toHaveLength(1)
    await board.updateTask(lead, { action: 'edit', taskId: producer.id, expectedRevision: grant.revision, description: 'progress' })
    await vi.advanceTimersByTimeAsync(20000)
    expect(steer).not.toHaveBeenCalled()
    const next = board.wait(lead, SIGNAL)
    await board.schedule(lead, 'pause')
    expect((await next).event?.kind).toBe('schedule_paused')
  })

  it('cancels outstanding deadlines on pause, withdrawal, disable and disposal', async () => {
    const { ctx, lead, teamFiber } = await setup(['hang'], { resourceReviewMinMs: 500, resourceReviewBudgetMs: 4000 })
    const board = ctx.agentTeams
    const path = { kind: 'path', type: 'file', path: 'shared' } as const
    const active = await board.createTask(lead, { subject: 'read', description: 'read', reads: [path] })
    const add = () => board.createTask(lead, { subject: 'write', description: 'write', writes: [path] })
    const notice = vi.spyOn(lead, 'steer')
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
    await board.schedule(lead, 'start')
    await vi.waitFor(() => { expect(board.getTask(lead, active.id).status).toBe('in_progress') })
    const remove = await add()
    const hold = () => board.graph(lead, { resource: path }).tasks.find(t => t.id === active.id)?.hold
    await vi.waitFor(() => { expect(hold()?.waiting).toBe(1) })
    await vi.advanceTimersByTimeAsync(3000)
    await board.schedule(lead, 'pause')
    expect(hold()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(5000)
    await board.schedule(lead, 'resume')
    await vi.waitFor(() => { expect(hold()?.waiting).toBe(1) })
    expect(hold()!.oldestWaitMs).toBeLessThan(1000)
    await board.updateTask(lead, { taskId: remove.id, expectedRevision: 1, action: 'delete' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(hold()).toBeUndefined()
    await add()
    await vi.waitFor(() => { expect(hold()?.waiting).toBe(1) })
    await board.setEnabled(lead, false)
    await vi.advanceTimersByTimeAsync(5000)
    await board.setEnabled(lead, true)
    await board.schedule(lead, 'resume')
    await vi.waitFor(() => { expect(hold()?.waiting).toBe(1) })
    await teamFiber.dispose()
    await vi.advanceTimersByTimeAsync(5000)
    expect(notice).not.toHaveBeenCalled()
  })

  it('counts five distinct unfinished writers and clears the hotspot immediately on completion', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    const add = (subject: string, blockedBy: TeamTaskId[] = []) => board.createTask(lead, {
      subject, description: subject, writes: [directory('src'), directory('src/shared')], blockedBy,
    })
    const first = await add('first')
    await board.updateTask(lead, { action: 'claim', taskId: first.id, expectedRevision: 1 })
    const remaining = []
    for (const subject of ['second', 'third', 'fourth']) {
      remaining.push(await add(subject, [first.id]))
      expect((await board.schedule(lead, 'status')).hotspots).toEqual([])
    }
    await board.createTask(lead, { subject: 'read', description: 'read', reads: [
      { kind: 'path', type: 'directory', path: 'src' },
    ], writes: [] })
    expect((await board.schedule(lead, 'status')).hotspots).toEqual([])
    remaining.push(await add('fifth', [first.id]))
    const writers = [first.id, ...remaining.map(t => t.id)]
    expect(await board.schedule(lead, 'status')).toMatchObject({
      writeHotspotThreshold: 5, dependencyBlocked: 4,
      hotspots: [{ resource: 'path:src', writers }, { resource: 'path:src/shared', writers }],
    })
    await board.updateTask(lead, { action: 'complete', taskId: first.id, expectedRevision: 2 })
    expect((await board.schedule(lead, 'status')).hotspots).toEqual([])
    const sixth = await add('sixth')
    expect((await board.schedule(lead, 'status')).hotspots[0]?.writers).toEqual([...writers.slice(1), sixth.id])
  })

  it('offers a non-executable goal and refills slots when a worker narrows a contested directory', async () => {
    const { ctx, lead } = await setup(['hang', 'hang'], { writeHotspotThreshold: 2 })
    const board = ctx.agentTeams
    const info = vi.spyOn(ctx.logger, 'info')
    const a = await board.createTask(lead, { subject: 'a', description: 'first', writes: [directory('src')] })
    const b = await board.createTask(lead, { subject: 'b', description: 'second', writes: [directory('src')] })
    await expect(board.schedule(lead, 'start', undefined, '  ')).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
    await board.schedule(lead, 'start', undefined, 'Ship both modules')
    await vi.waitFor(() => { expect(board.getTask(lead, a.id).status).toBe('in_progress') })
    const child = await waitRunning(ctx, board.getTask(lead, a.id).ownerId!)
    expect(await board.schedule(child, 'status')).toMatchObject({
      goal: 'Ship both modules', running: 1, available: 49, ready: 0, resourceBlocked: 1,
      hotspots: [{ resource: 'path:src', writers: [a.id, b.id] }],
    })
    const pressure = () => info.mock.calls.filter(([line]) => typeof line === 'string' && line.startsWith('team/pressure '))
    await vi.waitFor(() => { expect(pressure()).toHaveLength(1) })
    await board.updateTask(lead, { taskId: b.id, expectedRevision: 1, action: 'edit', description: 'other module' })
    await board.updateTask(lead, { taskId: b.id, expectedRevision: 2, action: 'edit', writes: [directory('src/b')] })
    await board.updateTask(child, { taskId: a.id, expectedRevision: 3, action: 'edit', writes: [directory('src/a')] })
    await vi.waitFor(() => { expect(board.getTask(lead, b.id).status).toBe('in_progress') })
    expect(await board.schedule(lead, 'status')).toMatchObject({ running: 2, resourceBlocked: 0, hotspots: [] })
    expect(board.listTasks(lead)).toHaveLength(2)
    expect(await board.schedule(lead, 'pause')).toMatchObject({ goal: 'Ship both modules' })
  })

  it('requeues an unsent reservation when the selected idle worker leaves during flush', async () => {
    const { ctx, lead } = await setup(['hang', 'hang'])
    const board = ctx.agentTeams
    const a = await board.createTask(lead, { subject: 'first', description: 'first', writes: [] })
    const b = await board.createTask(lead, { subject: 'next', description: 'next', blockedBy: [a.id], writes: [] })
    await board.schedule(lead, 'start')
    await vi.waitFor(() => { expect(board.getTask(lead, a.id).status).toBe('in_progress') })
    const child = await waitRunning(ctx, board.getTask(lead, a.id).ownerId!)
    const idle = await resident(ctx, lead, 'idle-view')
    let departed = false
    const get = ctx.agents.get.bind(ctx.agents)
    const lookup = vi.spyOn(ctx.agents, 'get').mockImplementation(id => id === child.id ? departed ? undefined : idle : get(id))
    const off = ctx.on('session/event', (_, event) => {
      if (event.type === 'team/task' && event.data.task.id === b.id && event.data.task.ownerId === child.id) departed = true
    }, { global: true })
    try {
      await board.updateTask(lead, { taskId: a.id, action: 'complete', expectedRevision: 3 })
      await vi.waitFor(() => { expect(board.getTask(lead, b.id)).toMatchObject({ status: 'in_progress', revision: 5 }) })
      expect(departed).toBe(true)
      expect(board.getTask(lead, b.id).ownerId).not.toBe(child.id)
      expect((await board.schedule(lead, 'status')).status).toBe('running')
    } finally {
      lookup.mockRestore()
      off()
      await board.schedule(lead, 'pause')
    }
  })

  it('pauses without launching any worker when a batch reservation flush is unconfirmed', async () => {
    const { ctx, lead, adapter } = await setup([])
    const board = ctx.agentTeams
    for (const subject of ['a', 'b', 'c']) {
      await board.createTask(lead, { subject, description: subject, reads: [], writes: [] })
    }
    const flush = ctx.sessions.flush.bind(ctx.sessions)
    const save = vi.spyOn(ctx.sessions, 'flush')
      .mockImplementationOnce(session => flush(session))
      .mockResolvedValueOnce(false)
    await board.schedule(lead, 'start')
    await vi.waitFor(async () => {
      const paused = await board.schedule(lead, 'status')
      expect(paused.status).toBe('paused')
      expect(paused.reason).toContain('unconfirmed')
    })
    expect(save).toHaveBeenCalledTimes(3)
    expect(board.listTasks(lead).map(t => t.status)).toEqual(['dispatching', 'dispatching', 'dispatching'])
    expect(adapter.requests).toHaveLength(0)
  })

  it('admits newly discovered work from a worker while all fifty slots are occupied', async () => {
    const { ctx, lead, adapter } = await setup(Array.from({ length: 50 }, () => 'hang' as const))
    const board = ctx.agentTeams
    const reads = [{ kind: 'path', type: 'file', path: 'shared.ts' }] as const
    for (let i = 0; i < 51; i++) {
      await board.createTask(lead, { subject: 'Reader ' + String(i), description: 'Inspect independently', reads, writes: [] })
    }
    await board.schedule(lead, 'start')
    await vi.waitFor(() => {
      expect(ctx.subagents.capacityOf(lead)).toEqual({ running: 50, limit: 50 })
      expect(board.listTasks(lead).filter(task => task.status === 'in_progress')).toHaveLength(50)
    }, { timeout: 20_000 })
    const admitted = board.listTasks(lead)
    expect(admitted.filter(task => task.status === 'pending')).toHaveLength(1)
    const parent = admitted.find(task => task.status === 'in_progress')!
    const worker = await waitRunning(ctx, parent.ownerId!)
    const discovered = await board.createTask(worker, {
      parentTaskId: parent.id, subject: 'Document API', description: 'List public exports',
      reads, writes: [{ kind: 'path', type: 'file', path: 'api.md' }],
    })
    expect(discovered).toMatchObject({ status: 'pending', ready: true, parentTaskId: parent.id, createdBy: worker.id })
    expect(board.listTasks(lead).filter(task => task.status === 'pending')).toHaveLength(2)
    expect(ctx.subagents.capacityOf(lead)).toEqual({ running: 50, limit: 50 })
    const assignment = JSON.stringify(adapter.requests[0]?.messages)
    expect(assignment).toContain('Publish independent work immediately with team_task_create (parent_task_id:')
    expect(assignment).toContain('even when all slots are busy')
    expect(assignment).toContain('Pass on user constraints')
    expect(assignment).toContain('Read named inputs together')
    expect(assignment).toContain('Before accessing a new path directly or through a command, request it with team_task_update edit')
    expect(assignment).toContain('team_task_update complete')
    expect(assignment).toContain('release it with team_task_update edit')
    expect(assignment).toContain('Drop reads after last use')
    await board.schedule(lead, 'pause')
  }, 30_000)

  it('shares reads, rejects an upgrade atomically, then allows it after release', async () => {
    const { ctx, lead } = await setup([])
    const file = { kind: 'path', type: 'file', path: 'src/index.ts' } as const
    const board = ctx.agentTeams
    const [a, b] = await Promise.all(['a', 'b'].map(subject => board.createTask(lead, {
      subject, description: subject, reads: [file], writes: [],
    })))
    await Promise.all([a!, b!].map(task => board.updateTask(lead, { action: 'claim', taskId: task.id, expectedRevision: 1 })))
    const info = vi.spyOn(ctx.logger, 'info')
    const upgrade = { action: 'edit', taskId: a!.id, expectedRevision: 2, writes: [file] } as const
    await expect(board.updateTask(lead, upgrade)).rejects.toMatchObject({ code: 'TEAM_RESOURCE_CONFLICT' })
    expect(board.listResources(lead)[0]?.readers).toEqual([a!.id, b!.id])
    await board.updateTask(lead, { action: 'complete', taskId: b!.id, expectedRevision: 2 })
    expect(await board.updateTask(lead, upgrade)).toMatchObject({ revision: 3, reads: [], writes: [file] })
    await board.updateTask(lead, { action: 'set_dependencies', taskId: a!.id, expectedRevision: 3, blockedBy: [b!.id] })
    const prefix = 'team/dependency-change '
    const records = info.mock.calls.flatMap(([line]) =>
      typeof line === 'string' && line.startsWith(prefix) ? [JSON.parse(line.slice(prefix.length)) as Record<string, unknown>] : [])
    expect(records).toMatchObject([
      { actorId: lead.id, taskId: a!.id, outcome: 'conflict', conflicts: [{ taskId: b!.id }] },
      { outcome: 'applied', revision: 3, before: { reads: [file] }, requested: { writes: [file] } },
      { action: 'set_dependencies', outcome: 'applied', revision: 4, requested: { blockedBy: [b!.id] } },
    ])
  })

  it('automatically starts work created by an executing child and honors dependencies', async () => {
    const { ctx, lead } = await setup(['hang', 'hang', 'hang'])
    const board = ctx.agentTeams
    const a = await board.createTask(lead, { subject: 'a', description: 'initial', reads: [], writes: [] })
    await board.schedule(lead, 'start')
    await vi.waitFor(() => { expect(board.getTask(lead, a.id).status).toBe('in_progress') })
    const child = await waitRunning(ctx, board.getTask(lead, a.id).ownerId!)
    await expect(board.schedule(child, 'pause')).rejects.toMatchObject({ code: 'TEAM_LEAD_REQUIRED' })
    const b = await board.createTask(child, { subject: 'b', description: 'split', parentTaskId: a.id, reads: [], writes: [] })
    const c = await board.createTask(child, { subject: 'c', description: 'later', blockedBy: [a.id], reads: [], writes: [] })
    await vi.waitFor(() => { expect(board.getTask(lead, b.id)).toMatchObject({ status: 'in_progress', createdBy: child.id, parentTaskId: a.id }) })
    expect(board.getTask(lead, c.id).ready).toBe(false)
    await board.updateTask(child, { action: 'complete', taskId: a.id, expectedRevision: 3 })
    await vi.waitFor(() => { expect(board.getTask(lead, c.id).status).toBe('in_progress') })
    await board.schedule(lead, 'pause')
  })

  it('wakes the Lead when only its own claim remains and invalidates blocked on new work', async () => {
    const { ctx, lead } = await setup(['hang'])
    const board = ctx.agentTeams
    const task = await board.createTask(lead, { subject: 'own work', description: 'own work' })
    await board.updateTask(lead, { taskId: task.id, action: 'claim', expectedRevision: 1 })
    await board.schedule(lead, 'start')
    expect((await board.wait(lead, SIGNAL)).status).toBe('blocked')
    await board.createTask(lead, { subject: 'new', description: 'new' })
    expect(durable(lead).schedule).toMatchObject({ status: 'running' })
    expect(durable(lead).schedule?.reason).toBeUndefined()
    const waiting = board.wait(lead, SIGNAL)
    await board.schedule(lead, 'pause')
    expect((await waiting).status).toBe('paused')
  })

  it('pauses a waiting Lead on unconfirmed worker settlement and permits recovery', async () => {
    const { ctx, lead } = await setup([textResponse('Unable to finish')])
    const board = ctx.agentTeams
    const task = await board.createTask(lead, { subject: 'worker', description: 'worker' })
    const flush = ctx.sessions.flush.bind(ctx.sessions)
    let inject = true
    vi.spyOn(ctx.sessions, 'flush').mockImplementation(async (session) => {
      if (session === lead.session && inject && durable(lead).tasks[0]?.status === 'failed') {
        inject = false
        return false
      }
      return flush(session)
    })
    await board.schedule(lead, 'start')
    expect((await board.wait(lead, SIGNAL)).status).toBe('paused')
    await vi.waitFor(async () => { expect((await board.schedule(lead, 'status')).reason).toContain('not confirmed') })
    await board.updateTask(lead, { taskId: task.id, action: 'delete', expectedRevision: board.getTask(lead, task.id).revision })
    await board.schedule(lead, 'resume')
    expect((await board.wait(lead, SIGNAL)).status).toBe('review')
  })

  it('invalidates review on late work and refuses stale acceptance', async () => {
    const { ctx, lead } = await setup(['hang'])
    const board = ctx.agentTeams
    await board.schedule(lead, 'start')
    await vi.waitFor(async () => { expect((await board.schedule(lead, 'status')).status).toBe('review') })
    const { revision } = await board.schedule(lead, 'status')
    const task = await board.createTask(lead, { subject: 'Late work', description: 'new', reads: [], writes: [] })
    await expect(board.schedule(lead, 'finish', revision)).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    await vi.waitFor(() => { expect(board.getTask(lead, task.id).status).toBe('in_progress') })
    await board.schedule(lead, 'pause')
  })

  it('keeps the reservation when a worker exits without completing until it has stopped', async () => {
    const { ctx, lead, adapter } = await setup([textResponse('Unable to finish')])
    const task = await ctx.agentTeams.createTask(lead, { subject: 'Worker', description: 'run', writes: [directory('src')] })
    await ctx.agentTeams.schedule(lead, 'start')
    await vi.waitFor(() => { expect(ctx.agentTeams.getTask(lead, task.id).status).toBe('failed') })
    expect(ctx.agentTeams.listResources(lead)[0]?.writers).toEqual([])
    expect((await ctx.agentTeams.wait(lead, SIGNAL)).event).toMatchObject({ kind: 'task_failed', taskId: task.id })
    expect((await ctx.agentTeams.wait(lead, SIGNAL)).event).toMatchObject({ kind: 'schedule_blocked' })
    await vi.waitFor(async () => { expect((await ctx.agentTeams.schedule(lead, 'status')).status).toBe('blocked') })
    expect(adapter.requests.map(request => request.sessionId)).not.toContain(lead.id)
    expect(lead.inbox.nextStep).toHaveLength(0)
  })

  it('matches directory holds against child files without blocking sibling paths', async () => {
    const { ctx, lead } = await setup([])
    const board = ctx.agentTeams
    const write = await board.createTask(lead, { subject: 'Write', description: 'Update', writes: [directory('src/team')] })
    await board.updateTask(lead, { taskId: write.id, action: 'claim', expectedRevision: 1 })
    const read = (path: string) => board.createTask(lead, {
      subject: 'Read', description: 'Inspect', reads: [{ kind: 'path', path, type: 'file' }], writes: [],
    })
    expect((await read('src/team/file.ts')).ready).toBe(false)
    expect((await read('src/teammates/file.ts')).ready).toBe(true)
    expect(board.listResources(lead).find(row => row.resource.path === 'src/team/file.ts')?.writers).toEqual([write.id])
  })
})
