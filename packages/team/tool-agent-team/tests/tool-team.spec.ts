import { executeModelToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { ToolCompositionError, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { type ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { FsVersion } from '@deepseek-ai/dsh-fs'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { type SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SubagentService, { NO_START_CAPABILITIES, SubagentError, type SubagentActivation } from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { renderPrompt, renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import * as ToolSubagentControl from '@deepseek-ai/dsh-tool-subagent-control'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import { serialize } from '@deepseek-ai/dsh-llm-deepseek/src/serialize.ts'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import { bindSubagentActivation } from '../../../subagent/subagent/tests/manager-internals.ts'
import TeamService, {
  TeamTaskId, type TeamId, type TeamResourceId, type TeamResourceView, type TeamGraphView, type TeamLeadSignal, type TeamScheduleWaitResult,
} from '../../agent-team/src/index.ts'
import * as toolTeam from '../src/index.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

function serializeRequest(request: GenerateOptions) {
  const connection = resolveAdapterOptions({ models: [{ id: request.model, systemPromptUpdate: 'in-history' }] })
  return serialize(request, connection, request.messages, new Map(), () => undefined)
}

function runtimeContextText(request: GenerateOptions) {
  const context = request.messages.findLast(message => message.source?.kind === 'runtime-context')
  return context?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

const SIGNAL = new AbortController().signal
const controls = ['team_schedule_finish', 'team_schedule_pause', 'team_schedule_resume', 'team_schedule_start', 'team_schedule_wait']
const TEAM_TOOLS = [
  'team_graph',
  'team_graph_plan',
  'team_resource_get',
  'team_resource_list',
  'team_schedule_status',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
]
const leadIdentity = (_agent: Agent): string => 'You are the root agent. Your name is "lead".'

const roots: string[] = []
const contexts = new Set<Context>()
let callNumber = 0

/** Session query implementation whose search faces are outside these tests. */
class TestSessionQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('session search is not configured in this test'))
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const ctx of contexts) await ctx.fiber.dispose()
  contexts.clear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup(script: ConstructorParameters<typeof MockAdapter>[0], enabled = true, workingDirectory = false) {
  const ctx = new Context()
  contexts.add(ctx)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory })
  await mountWorkingDirectoryFixture(ctx)
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-tool-team-'))
  roots.push(storageRoot)
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(SubagentService)
  await ctx.plugin(ToolSubagentControl)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  await ctx.plugin(TeamService)
  const fiber = await ctx.plugin(toolTeam)
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const lead = await ctx.agentLoop.create(brandString<SessionId>('tool-team-lead'), { provider: 'mock', model: 'mock' })
  if (enabled) await ctx.agentTeams.setEnabled(lead, true)
  return { ctx, lead, fiber, adapter }
}

async function execute(
  ctx: Context,
  agent: Agent | undefined,
  name: string,
  args: unknown,
  signal: AbortSignal = SIGNAL,
) {
  return await executeToolFixture(ctx, {
    callId: brandString<ToolCallId>(`team-call-${++callNumber}`),
    name,
    arguments: args,
    signal,
    ...agent === undefined ? {} : { agent, toolStep: ToolStep.capture(ctx.tools, agent) },
  })
}

function text(result: Awaited<ReturnType<typeof execute>>): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

/** Observe wait subscription before committing a competing task change. */
async function startWait(ctx: Context, agent: Agent) {
  const entered = Promise.withResolvers<undefined>()
  const off = ctx.on('tools/execute', (exec, next) => {
    const result = next()
    if (exec.name === 'wait_agent' && exec.agent === agent) entered.resolve(undefined)
    return result
  })
  const result = execute(ctx, agent, 'wait_agent', { timeout_ms: 10_000 })
  await entered.promise
  off()
  return { result }
}

/** Start a continuable child of the Lead with a task description. */
async function spawn(ctx: Context, lead: Agent, description: string | undefined, prompt: string, provider = 'spawn'): Promise<SubagentActivation> {
  const started = await ctx.subagents.startActivation({
    provider,
    label: `${description ?? 'shared'} task`,
    prompt: [{ type: 'text', text: prompt }], parent: lead,
    signal: SIGNAL,
    delivery: 'parent',
  })
  return started
}

async function assembly(ctx: Context, agent: Agent) {
  const scope = scopeOf(agent.ctx)
  if (scope === undefined) throw new Error('expected Agent scope')
  return await ctx.systemPrompt.assemble({ scope, agent, toolStep: ToolStep.capture(ctx.tools, agent) })
}

function teamTools(assembled: Awaited<ReturnType<typeof assembly>>): string[] {
  return assembled.tools.map(schema => schema.name).filter(name => TEAM_TOOLS.includes(name)).sort()
}

function agentIdentity(name: string, parentName = 'lead'): string {
  return `You are a subagent delegated by agent ${JSON.stringify(parentName)}.\nYour name is ${JSON.stringify(name)}.\nThe root agent of your collaboration tree is "lead".`
}

async function runTurn(agent: Agent, text: string): Promise<void> {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await agent.whenIdle()
}

async function waitRunning(ctx: Context, id: SessionId): Promise<Agent> {
  return vi.waitFor(() => {
    const child = ctx.agents.get(id)
    expect(child?.status).toBe('running')
    return child!
  }, { timeout: 5_000 })
}

async function waitNoAgent(ctx: Context, id: SessionId): Promise<void> {
  await vi.waitFor(() => { expect(ctx.agents.get(id)).toBeUndefined() }, { timeout: 5_000 })
}

describe('dsh-tool-team', () => {
  it.each([true, false])('cancels reassignment without appending when discovery observes cancellation: %s', async (observesCancellation) => {
    const { ctx, lead } = await setup(['hang'])
    const childActivation = await spawn(ctx, lead, 'worker', 'stay running')
    const childId = childActivation.childId
    await waitRunning(ctx, childId)
    const task = await ctx.agentTeams.createTask(lead, { subject: 'work', description: 'assign work' })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const discover = ctx.subagents.listDescendants.bind(ctx.subagents)
    const lookup = vi.spyOn(ctx.subagents, 'listDescendants').mockImplementationOnce(async (...args) => {
      entered.resolve(undefined)
      await release.promise
      return discover(args[0], observesCancellation ? args[1] : undefined)
    })
    const controller = new AbortController()
    const result = execute(ctx, lead, 'team_task_update', {
      task_id: task.id, expected_revision: task.revision, action: 'reassign', owner: childId,
    }, controller.signal)
    try {
      await entered.promise
      expect(lookup.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal)
      controller.abort(new Error('stop assignment'))
    } finally {
      release.resolve(undefined)
    }
    expect(await result).toMatchObject({ isError: true })
    expect(ctx.agentTeams.getTask(lead, task.id)).toEqual(task)
    await using stored = await ctx.sessionPersistence.open(lead.id, 'read')
    expect((await stored.read()).events.filter(event => event.type === 'team/task')).toHaveLength(1)
  })

  it('accepts and reports task owners by agent name', async () => {
    const { ctx, lead } = await setup(['hang'])
    const childActivation = await spawn(ctx, lead, 'worker', 'stay running')
    await waitRunning(ctx, childActivation.childId)
    const task = await ctx.agentTeams.createTask(lead, { subject: 'work', description: 'assign by name' })
    const reassigned = await execute(ctx, lead, 'team_task_update', {
      task_id: task.id, expected_revision: task.revision, action: 'reassign', owner: childActivation.name,
    })
    expect(JSON.parse(text(reassigned))).toMatchObject({ owner: 'agent-1' })
    expect(JSON.parse(text(reassigned))).not.toHaveProperty('ownerId')
    expect(ctx.agentTeams.getTask(lead, task.id)).toMatchObject({ ownerId: childActivation.childId, ownerName: 'agent-1' })
    expect(JSON.parse(text(reassigned))).not.toHaveProperty('ownerName')
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', { owner: 'agent-1' }))))
      .toMatchObject({ tasks: [{ id: task.id, owner: 'agent-1' }] })
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', { owner: 'lead' })))).toEqual({ tasks: [] })
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_get', { task_id: task.id })))).toMatchObject({ owner: 'agent-1' })
    await childActivation.dispose()
    await waitNoAgent(ctx, childActivation.childId)
  })

  it('keeps Team tools local when an external activation starts and settles', async () => {
    const { ctx, lead } = await setup([])
    const externalId = brandString<SessionId>('team-external-result')
    ctx.effect(() => ctx.subagents.registerProvider({
      name: 'external-team-fixture', inheritsParentContext: false, capabilities: NO_START_CAPABILITIES,
      start: async () => ({
        id: externalId,
        result: Promise.resolve({ output: [{ type: 'text', text: 'External result' }], stopReason: 'completed' }),
        dispose: async () => {},
      }),
    }))
    const activation = await ctx.subagents.startActivation({
      parent: lead, provider: 'external-team-fixture', label: 'Remote inspection',
      prompt: [{ type: 'text', text: 'Inspect remotely' }],
      delivery: 'caller', signal: SIGNAL,
    })
    try {
      expect(await activation.result).toMatchObject({ stopReason: 'completed' })
      expect(ctx.agents.get(externalId)).toBeUndefined()
      expect(await execute(ctx, lead, 'team_task_list', {})).toMatchObject({ isError: false })
    } finally {
      await activation.dispose()
    }
  })

  it('uses board dispatch guidance only while Team mode is active', async () => {
    const { ctx, lead } = await setup([])
    for (const [name, order, text] of [
      ['tool:subagent', 'TOOL_SUBAGENT', 'End your turn to wait for direct delegations.'],
      ['tool:custom_workflow', 'TOOL_WORKFLOW', 'Use a script to fan out work.'],
      ['local:notes', 'TOOL_WORKFLOW', 'Project conventions.'],
    ] as const) ctx.systemPrompt.section({ name, order: ctx.systemPrompt.getSectionOrder(order), text })
    const enabled = renderPrompt(await assembly(ctx, lead))
    expect(enabled).toContain(`up to ${ctx.subagents.maxActiveSubagents} subagents concurrently`)
    expect(enabled).toContain('Use the custom_workflow tool for explicitly requested scripted workflows')
    expect(enabled).toContain('Project conventions.')
    expect(enabled).not.toContain('End your turn')
    expect(enabled).not.toContain('Use a script to fan out work.')
    await ctx.agentTeams.setEnabled(lead, false)
    const disabled = renderPrompt(await assembly(ctx, lead))
    expect(disabled).toContain('End your turn to wait for direct delegations.')
    expect(disabled).toContain('Use a script to fan out work.')
    expect(disabled).not.toContain('team_task_create')
  })

  it('adds task tools and policy alongside shared subagent identity', async () => {
    const { ctx, lead } = await setup(['hang', 'hang'])
    const leadAssembly = await assembly(ctx, lead)
    expect(teamTools(leadAssembly)).toEqual(TEAM_TOOLS)
    const teamTool = (name: string) => ctx.tools.get(name, scopeOf(lead.ctx))
    expect(TEAM_TOOLS.map(name => teamTool(name)?.host)).toEqual(TEAM_TOOLS.map(() => 'independent'))
    expect(teamTool('team_task_get')?.isConcurrencySafe?.({ task_id: '1' })).toBe(true)
    expect(teamTool('team_task_list')?.isConcurrencySafe?.({})).toBe(true)
    expect(teamTool('team_graph')?.isConcurrencySafe?.({})).toBe(true)
    const changes = [{ task_id: 'task-1', expected_revision: 1, writes: [] }]
    expect(teamTool('team_graph_plan')?.isConcurrencySafe?.({ changes })).toBe(true)
    expect(teamTool('team_graph_plan')?.isConcurrencySafe?.({ changes, apply: true })).toBe(false)
    for (const name of ['team_task_create', 'team_task_update', 'team_schedule_wait']) {
      expect(teamTool(name)).toBeDefined()
      expect(teamTool(name)).not.toHaveProperty('isConcurrencySafe')
    }
    const leadPrompt = renderPrompt(leadAssembly)
    expect(leadPrompt).toContain('Agent Teams is available in this session')
    expect(leadPrompt).toContain('Default to parallel execution')
    expect(leadPrompt).toContain('Many agents can work in this workspace at once')
    expect(leadPrompt).toContain('Before you or a program you run reads or writes any other workspace path')
    expect(leadPrompt).toContain('request it with team_task_update (action edit, task_id, expected_revision)')
    expect(leadPrompt).toContain('Wait for the edit to succeed before using new paths')
    expect(leadPrompt).not.toContain('request extra paths automatically')
    expect(leadPrompt).toContain('applicable user constraints on tools, scope and paths')
    expect(leadPrompt).toContain('when outputs and paths are clear, publish tasks in your first response')
    expect(leadPrompt).toContain('run discovery alongside known work')
    expect(leadPrompt).toContain('Batch independent reads')
    expect(leadPrompt).toContain('use the matching Team grant directly')
    expect(leadPrompt).toContain('If missing or stale, get the current assignment with team_task_get')
    expect(leadPrompt).toContain('Add plan milestones only for useful decisions')
    expect(leadPrompt).toContain('one call per distinct task in the same response')
    expect(leadPrompt).toContain('Do not wait for approval, free slots')
    expect(leadPrompt).toContain('team_schedule_start')
    expect(leadPrompt).toContain('delete obsolete pending tasks')
    expect(leadPrompt).toContain('team_schedule_resume and the revised plan')
    expect(leadPrompt).toContain('Do not poll workers or the board')
    expect(leadPrompt).toContain('Publish independent discoveries early')
    expect(leadPrompt).toContain('even at the delegation depth limit')
    expect(leadPrompt).toContain('When dispatch is active and you have no action to take, call team_schedule_wait alone')
    expect(leadPrompt).toContain('team_graph_plan')
    expect(leadPrompt).toContain('If inputPending is true, address incoming messages')
    expect(leadPrompt).toContain('use event.kind, strategy.action and strategy.tools to handle the current event')
    const wait = leadAssembly.tools.find(tool => tool.name === 'team_schedule_wait')
    expect(wait?.description).toContain('wait for a Team event and its strategy')
    for (const guidance of [leadPrompt, wait?.description]) {
      expect(guidance).not.toMatch(/\bFIFO\b|queue order|oldest queued|event\.sequence/iu)
    }
    expect(leadPrompt).toContain('after receiving schedule_review and verifying outputs')
    expect(leadPrompt).toContain('Publish stable outputs before releasing writes')
    expect(renderContextSnapshot(leadAssembly)).toContain(leadIdentity(lead))
    expect((await ctx.systemPrompt.assemble()).contexts.some(context => context.name === 'team:identity')).toBe(false)
    expect(leadAssembly.tools.map(schema => schema.name)).not.toContain('spawn_teammate')
    // Messaging, listing, and interruption stay the global subagent controls.
    for (const name of ['send_message', 'list_agents', 'interrupt_agent', 'wait_agent']) {
      expect(ctx.tools.get(name, scopeOf(lead.ctx))).toBe(ctx.tools.get(name))
    }

    const namedActivation = await spawn(ctx, lead, 'reviewer', 'stay available')
    const namedId = namedActivation.childId
    const unnamedActivation = await spawn(ctx, lead, undefined, 'stay available too')
    const unnamedId = unnamedActivation.childId
    for (const activation of [namedActivation, unnamedActivation]) {
      const child = await waitRunning(ctx, activation.childId)
      const childAssembly = await assembly(ctx, child)
      expect(teamTools(childAssembly)).toEqual(TEAM_TOOLS)
      expect(renderPrompt(childAssembly)).toBe(leadPrompt)
      expect(renderContextSnapshot(childAssembly)).toContain(agentIdentity(activation.name))
      expect(ctx.tools.get('send_message', scopeOf(child.ctx))).toBe(ctx.tools.get('send_message'))
    }
    await namedActivation.dispose()
    await unnamedActivation.dispose()
    await Promise.all([waitNoAgent(ctx, namedId), waitNoAgent(ctx, unnamedId)])
  })

  it.each([
    ['spawn', undefined], ['fork', undefined], ['fork', 'in-history'],
  ] as const)('records %s teammate identity with update mode %s and keeps the wire prefix', async (provider, systemPromptUpdate) => {
    const { ctx, lead, adapter } = await setup([textResponse('parent answer'), textResponse('child answer')])
    if (systemPromptUpdate !== undefined) adapter.systemPromptUpdate = systemPromptUpdate
    await runTurn(lead, 'Parent task')
    const parentRequest = serializeRequest(adapter.requests[0]!)
    const parentHistory = structuredClone(lead.session.deriveMessages())
    const childActivation = await spawn(ctx, lead, 'reviewer', 'Review the work', provider)
    const childId = childActivation.childId
    await waitNoAgent(ctx, childId)
    const childRequest = serializeRequest(adapter.requests[1]!)
    expect(childRequest.tools).toEqual(parentRequest.tools?.filter(tool => !controls.includes(tool.name)))
    expect(childRequest.system).toEqual(parentRequest.system)
    if (provider === 'fork') {
      expect(childRequest.messages.slice(0, parentRequest.messages.length)).toEqual(parentRequest.messages)
      expect(adapter.requests[1]!.messages.slice(0, parentHistory.length)).toEqual(parentHistory)
    } else {
      expect(JSON.stringify(childRequest.messages)).not.toContain('Parent task')
    }
    expect(runtimeContextText(adapter.requests[1]!)).toContain(agentIdentity('agent-1'))
  })

  it('reuses the inherited Lead identity in an ordinary fork', async () => {
    const { ctx, lead, adapter } = await setup([textResponse('parent answer'), textResponse('fork answer')])
    await runTurn(lead, 'Parent task')
    const seed = lead.session.snapshotEvents()
    const handle = await ctx.agents.create({
      sessionId: brandString<SessionId>('ordinary-team-fork'),
      seed,
      inheritedEventCount: SessionLogOffset(seed.length),
      meta: { parentSession: lead.id, isSeeded: true },
      agentOptions: { provider: 'mock', model: 'mock' },
      signal: SIGNAL,
    })
    expect(ctx.agentTeams.isEnabled(handle.agent)).toBe(false)
    await ctx.agentTeams.setEnabled(handle.agent, true)
    await runTurn(handle.agent, 'Continue independently')
    const parentRequest = serializeRequest(adapter.requests[0]!)
    const childRequest = serializeRequest(adapter.requests[1]!)
    expect(childRequest.tools).toEqual(parentRequest.tools)
    expect(childRequest.messages.slice(0, parentRequest.messages.length)).toEqual(parentRequest.messages)
    expect(childRequest.messages.at(-1)?.content).toContainEqual({ type: 'text', text: 'Continue independently' })
    expect(runtimeContextText(adapter.requests[1]!)).toContain(leadIdentity(handle.agent))
    expect(handle.agent.session.snapshotEvents().slice(seed.length).filter(event =>
      event.type === 'user/message' && event.data.source.kind === 'runtime-context')).toHaveLength(0)
    expect(handle.agent.session.snapshotEvents().slice(0, seed.length)).toEqual(seed)
    expect(ctx.subagents.rootOf(handle.agent)).toBe(handle.agent)
    await handle.dispose()
  })

  it('identifies nested descendants with the tree root rather than their direct parent', async () => {
    const { ctx, lead } = await setup([])
    const child = await ctx.agents.create({
      sessionId: brandString<SessionId>('identity-child'),
      meta: { parentSession: lead.id, origin: 'subagent' },
      setup: (_ctx, agent) => { bindSubagentActivation(ctx, agent, lead) },
    })
    const nested = await ctx.agents.create({
      sessionId: brandString<SessionId>('identity-nested'),
      meta: { parentSession: child.agent.id, origin: 'subagent' },
      setup: (_ctx, agent) => { bindSubagentActivation(ctx, agent, lead, [lead.id, child.agent.id]) },
    })
    expect(renderContextSnapshot(await assembly(ctx, nested.agent))).toContain(agentIdentity(nested.agent.id, child.agent.id))
    expect(renderContextSnapshot(await assembly(ctx, nested.agent))).not.toContain(`The root agent of your collaboration tree is ${JSON.stringify(child.agent.id)}.`)
  })

  it.each([undefined, 'in-history'] as const)('appends current Lead identity to a teammate fork with update mode %s', async (systemPromptUpdate) => {
    const { ctx, lead, adapter } = await setup([textResponse('review done'), textResponse('lead notified'), textResponse('fork answer')])
    if (systemPromptUpdate !== undefined) adapter.systemPromptUpdate = systemPromptUpdate
    const teammateActivation = await spawn(ctx, lead, 'reviewer', 'Review the work')
    const teammateId = teammateActivation.childId
    await waitNoAgent(ctx, teammateId)
    await using persisted = await ctx.sessionPersistence.open(teammateId, 'read')
    const { events: seed } = await persisted.read()
    const handle = await ctx.agents.create({
      sessionId: brandString<SessionId>('fork-from-teammate'),
      seed,
      inheritedEventCount: SessionLogOffset(seed.length),
      meta: { parentSession: teammateId, isSeeded: true },
      agentOptions: { provider: 'mock', model: 'mock' },
      signal: SIGNAL,
    })
    try {
      await ctx.agentTeams.setEnabled(handle.agent, true)
      const inheritedHistory = structuredClone(handle.agent.session.deriveMessages())
      await runTurn(handle.agent, 'Continue independently')
      const original = serializeRequest(adapter.requests.find(request => request.sessionId === teammateId)!)
      const forkRequest = adapter.requests.find(request => request.sessionId === handle.agent.id)!
      const fork = serializeRequest(forkRequest)
      expect(fork.tools?.filter(tool => !controls.includes(tool.name))).toEqual(original.tools)
      expect(fork.messages.slice(0, original.messages.length)).toEqual(original.messages)
      expect(forkRequest.messages.slice(0, inheritedHistory.length)).toEqual(inheritedHistory)
      expect(runtimeContextText(forkRequest)).toContain(leadIdentity(handle.agent))
      expect(handle.agent.session.snapshotEvents().slice(0, seed.length)).toEqual(seed)
    } finally {
      await handle.dispose()
    }
  })

  it('restores compacted identity and does not repeat an unchanged retained snapshot', async () => {
    const { ctx, lead, adapter } = await setup([
      toolCallResponse('first-list', 'team_task_list', {}),
      toolCallResponse('second-list', 'team_task_list', {}),
      textResponse('done'),
    ])
    ctx.on('agent/pre-step', async ({ agent, step }, next) => {
      if (step === 3) {
        const identity = agent.session.snapshotEvents().find(event => event.type === 'user/message'
          && event.data.source.kind === 'runtime-context')
        if (identity === undefined) throw new Error('expected teammate runtime context')
        agent.session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: 'Compacted earlier context.' }],
          source: { kind: 'test-compaction' },
        }), {
          surfaceOp: { op: 'replace', startSeq: identity.seq, endSeq: identity.seq },
          sourceEventSeqs: [identity.seq],
        })
      }
      return next()
    })
    const childActivation = await spawn(ctx, lead, 'reviewer', 'Review the work')
    const childId = childActivation.childId
    await waitNoAgent(ctx, childId)
    for (const request of adapter.requests.filter(request => request.sessionId === childId)) {
      const snapshots = request.messages.filter(message => message.source?.kind === 'runtime-context')
      expect(snapshots).toHaveLength(1)
      expect(runtimeContextText(request)).toContain(agentIdentity('agent-1'))
    }
    await using persisted = await ctx.sessionPersistence.open(childId, 'read')
    const { events } = await persisted.read()
    expect(events.filter(event => event.type === 'user/message'
      && event.data.source.kind === 'runtime-context')).toHaveLength(2)
  })

  it('keeps required agent identities when optional runtime context is suppressed', async () => {
    const { ctx, lead, adapter } = await setup([textResponse('worker done')])
    ctx.systemPrompt.suppressRuntimeContext()
    const childActivation = await spawn(ctx, lead, 'reviewer', 'Review the work')
    const childId = childActivation.childId
    await waitNoAgent(ctx, childId)
    expect(renderContextSnapshot(await assembly(ctx, lead))).toContain(leadIdentity(lead))
    expect(runtimeContextText(adapter.requests[0]!)).toContain(agentIdentity('agent-1'))
  })

  it('keeps ordinary inbox waiting when the task plugin unloads', async () => {
    const { ctx, lead, fiber } = await setup([])
    await fiber.dispose()
    lead.inject(createUserMessage({ content: [{ type: 'text', text: 'pending input' }], source: { kind: 'user' } }))
    const result = await execute(ctx, lead, 'wait_agent', {})
    expect(result.isError).toBe(false)
    expect(JSON.parse(text(result))).toEqual({ timedOut: false })
    expect(lead.inbox.nextStep).toHaveLength(1)
  })

  it('previews and commits a change from consuming an output to reading its current version', async () => {
    const { ctx, lead } = await setup([])
    const file = { kind: 'path', type: 'file', path: 'src/catalog.js' } as const
    const reader = await ctx.agentTeams.createTask(lead, { subject: 'Review', description: 'Check exports', reads: [file] })
    const writer = await ctx.agentTeams.createTask(lead, { subject: 'Publish', description: 'Change exports', writes: [file] })
    const initial = await execute(ctx, lead, 'team_graph', { resource: file, limit: 1, cursor: 0 })
    expect(JSON.parse(text(initial))).toMatchObject({
      summary: { ready: 1 }, nextCursor: 1,
      edges: [{ from: writer.id, to: reader.id, reason: 'produce', fromAccess: 'write', toAccess: 'read' }],
    })
    const reads = [{ ...file, version: 'current' }]
    const changes = [{ task_id: reader.id, expected_revision: reader.revision, reads, description: 'Check the original exports' }]
    const preview = await execute(ctx, lead, 'team_graph_plan', { changes })
    expect(JSON.parse(text(preview))).toMatchObject({ applied: false, gainedReady: [reader.id], lostReady: [writer.id] })
    const current = await execute(ctx, lead, 'team_task_get', { task_id: reader.id })
    expect(JSON.parse(text(current))).toMatchObject({ reads: [file], resourceBlockedBy: [writer.id], revision: 1 })
    const applied = await execute(ctx, lead, 'team_graph_plan', { changes, apply: true })
    expect(JSON.parse(text(applied))).toEqual({ ...JSON.parse(text(preview)), applied: true })
    const updated = await execute(ctx, lead, 'team_graph', { task_id: reader.id })
    expect(JSON.parse(text(updated))).toMatchObject({ edges: [{ from: reader.id, to: writer.id, reason: 'current' }] })
    const stale = await execute(ctx, lead, 'team_graph_plan', { changes, apply: true })
    expect(stale.error?.info).toEqual({ name: 'TeamError', code: 'TEAM_TASK_STALE_REVISION' })
    expect(ctx.agentTeams.getTask(lead, reader.id)).toMatchObject({ reads, revision: 2, ready: true })
  })

  it('replaces a producer only after removing the explicit dependency and retains the derived read edge', async () => {
    const { ctx, lead } = await setup([])
    const file = { kind: 'path', type: 'file', path: 'generated.js' }
    const create = async (subject: string, fields: object) => {
      const result = await execute(ctx, lead, 'team_task_create', { subject, description: subject, reads: [], writes: [], ...fields })
      expect(result.isError, text(result)).toBe(false)
      return JSON.parse(text(result)) as { id: string; revision: number }
    }
    const old = await create('Legacy build', { writes: [file] })
    const check = await create('Check exports', { reads: [file], blocked_by: [old.id] })
    const replacement = await create('New build', { writes: [file] })
    const remove = () => execute(ctx, lead, 'team_task_update', {
      action: 'delete', task_id: old.id, expected_revision: old.revision,
    })
    expect((await remove()).error?.info).toEqual({ name: 'TeamError', code: 'TEAM_TASK_HAS_DEPENDENTS' })
    const change = await execute(ctx, lead, 'team_task_update', {
      action: 'set_dependencies', task_id: check.id, expected_revision: check.revision, blocked_by: [],
    })
    expect(JSON.parse(text(change))).toMatchObject({
      revision: 2, blockedBy: [], resourceBlockedBy: [old.id, replacement.id], ready: false,
    })
    expect(JSON.parse(text(await remove()))).toMatchObject({ status: 'deleted' })
    const current = await execute(ctx, lead, 'team_task_get', { task_id: check.id })
    expect(JSON.parse(text(current))).toMatchObject({ revision: 2, blockedBy: [], resourceBlockedBy: [replacement.id], ready: false })
    const graph = await execute(ctx, lead, 'team_graph', {})
    expect(JSON.parse(text(graph))).toMatchObject({ edges: [{ from: replacement.id, to: check.id, reason: 'produce' }] })
  })

  it('only gives the assigned worker its original revision and forces a fresh read after a Lead edit', async () => {
    const { ctx, lead } = await setup(['hang'])
    const board = ctx.agentTeams
    const reads = [{ kind: 'path', type: 'file', path: 'input.json', version: 'current' }] as const
    const writes = [{ kind: 'path', type: 'file', path: 'out.json' }] as const
    const task = await board.createTask(lead, { subject: 'Build', description: 'Write the result', reads, writes })
    await board.schedule(lead, 'start')
    await vi.waitFor(() => { expect(board.getTask(lead, task.id).status).toBe('in_progress') })
    const assigned = board.getTask(lead, task.id)
    const worker = await waitRunning(ctx, assigned.ownerId!)
    expect(board.initialGrant(lead)).toBeUndefined()
    const grant = board.initialGrant(worker)!
    expect(grant).toEqual({ taskId: task.id, revision: assigned.revision, reads, writes })
    grant.reads.length = 0
    expect(board.initialGrant(worker)?.reads).toEqual(reads)
    const original = await assembly(ctx, worker)
    const prefix = 'Team grant '
    expect(renderContextSnapshot(original)).toContain(prefix + JSON.stringify({
      task_id: task.id, expected_revision: assigned.revision, reads, writes,
    }))
    expect(renderContextSnapshot(await assembly(ctx, lead))).not.toContain(prefix)
    const changed = await board.updateTask(lead, {
      taskId: task.id, expectedRevision: assigned.revision, action: 'edit', description: 'Round the result',
    })
    expect(board.initialGrant(worker)).toBeUndefined()
    const refreshed = ctx.systemPrompt.refreshContext(original, { agent: worker, scope: scopeOf(worker.ctx)! })
    expect(renderContextSnapshot(refreshed)).not.toContain(prefix)
    const stale = await execute(ctx, worker, 'team_task_update', {
      action: 'complete', task_id: task.id, expected_revision: grant.revision,
    })
    expect(stale.error?.info).toEqual({ name: 'TeamError', code: 'TEAM_TASK_STALE_REVISION' })
    const current = await execute(ctx, worker, 'team_task_get', { task_id: task.id })
    expect(JSON.parse(text(current))).toMatchObject({ revision: changed.revision, description: 'Round the result' })
    await board.schedule(lead, 'pause')
  })

  it('requires the worker to open an assignment with a saved handoff', async () => {
    const { ctx, lead } = await setup(['hang'])
    const board = ctx.agentTeams
    const pending = await board.createTask(lead, { subject: 'Review', description: 'Finish the review' })
    const output = 'Only the second chapter remains'
    await board.updateTask(lead, { taskId: pending.id, action: 'edit', expectedRevision: pending.revision, output })
    await board.schedule(lead, 'start')
    await vi.waitFor(() => { expect(board.getTask(lead, pending.id).status).toBe('in_progress') })
    const task = board.getTask(lead, pending.id)
    const owner = await waitRunning(ctx, task.ownerId!)
    expect(board.initialGrant(owner)).toBeUndefined()
    expect(renderContextSnapshot(await assembly(ctx, owner))).not.toContain('Team grant ')
    const result = await execute(ctx, owner, 'team_task_get', { task_id: pending.id })
    expect(JSON.parse(text(result))).toMatchObject({ revision: task.revision, output })
    await board.schedule(lead, 'pause')
  })

  it('keeps a running writer in charge during a paused replan until the owner yields', async () => {
    const { ctx, lead } = await setup(['hang'])
    const board = ctx.agentTeams
    const file = { kind: 'path', type: 'file', path: 'index.js' } as const
    const writer = await board.createTask(lead, { subject: 'Build', description: 'Generate exports', writes: [file] })
    const reader = await board.createTask(lead, { subject: 'Verify', description: 'Inspect exports', reads: [file] })
    await board.schedule(lead, 'start')
    await vi.waitFor(() => { expect(board.getTask(lead, writer.id).status).toBe('in_progress') })
    const current = board.getTask(lead, writer.id)
    const owner = await waitRunning(ctx, current.ownerId!)
    await board.schedule(lead, 'pause')
    const target = { task_id: writer.id, expected_revision: current.revision }
    for (const change of [
      { action: 'delete' }, { action: 'complete' }, { action: 'release' },
      { action: 'reassign' }, { action: 'reassign', owner: 'lead' },
      { action: 'edit', writes: [] }, { action: 'edit', reads: [file] },
    ]) {
      const result = await execute(ctx, lead, 'team_task_update', { ...target, ...change })
      expect(result.error?.info, text(result)).toEqual({ name: 'TeamError', code: 'TEAM_TASK_BLOCKED' })
      expect(board.getTask(lead, writer.id)).toEqual(current)
      expect(board.getTask(lead, reader.id)).toMatchObject({ ready: false, resourceBlockedBy: [writer.id] })
    }
    const yielded = await execute(ctx, owner, 'team_task_update', { ...target, action: 'yield', output: 'No files changed' })
    expect(yielded.isError, text(yielded)).toBe(false)
    expect(board.initialGrant(owner)).toBeUndefined()
    expect(board.getTask(lead, reader.id).ready).toBe(false)
    const removed = await execute(ctx, lead, 'team_task_update', {
      task_id: writer.id, expected_revision: current.revision + 1, action: 'delete',
    })
    expect(removed.isError, text(removed)).toBe(false)
    const ready = board.getTask(lead, reader.id)
    expect(ready.ready).toBe(true)
    expect(ready.resourceBlockedBy).toBeUndefined()
  })

  it('preserves both pending tasks when a batched rewrite is unauthorized or its second revision is stale', async () => {
    const { ctx, lead } = await setup(['hang'])
    const activation = await spawn(ctx, lead, 'worker', 'wait')
    const worker = await waitRunning(ctx, activation.childId)
    const file = { kind: 'path', type: 'file', path: 'generated.js' }
    const reader = await ctx.agentTeams.createTask(lead, { subject: 'Check', description: 'Check exports' })
    const writer = await ctx.agentTeams.createTask(worker, { subject: 'Build', description: 'Build exports' })
    const plan = (caller: Agent, revision: number) => execute(ctx, caller, 'team_graph_plan', {
      apply: true, changes: [
        { task_id: reader.id, expected_revision: reader.revision, reads: [file] },
        { task_id: writer.id, expected_revision: revision, writes: [file] },
      ],
    })
    const denied = await plan(worker, writer.revision)
    expect(denied.error?.info).toEqual({ name: 'TeamError', code: 'TEAM_LEAD_REQUIRED' })
    expect(ctx.agentTeams.listTasks(lead)).toEqual([reader, writer])
    const updated = await execute(ctx, lead, 'team_task_update', {
      task_id: writer.id, expected_revision: writer.revision, action: 'edit', description: 'Build named exports',
    })
    const { revision } = JSON.parse(text(updated)) as { revision: number }
    const before = ctx.agentTeams.listTasks(lead)
    const stale = await plan(lead, writer.revision)
    expect(stale.error?.info).toEqual({ name: 'TeamError', code: 'TEAM_TASK_STALE_REVISION' })
    expect(ctx.agentTeams.listTasks(lead)).toEqual(before)
    const retried = await plan(lead, revision)
    expect(JSON.parse(text(retried))).toMatchObject({ applied: true, lostReady: [reader.id] })
    expect(ctx.agentTeams.getTask(lead, reader.id)).toMatchObject({ revision: 2, reads: [file], resourceBlockedBy: [writer.id] })
    expect(ctx.agentTeams.getTask(lead, writer.id)).toMatchObject({ revision: 3, writes: [file], description: 'Build named exports' })
    await activation.dispose()
    await waitNoAgent(ctx, activation.childId)
  })

  it('reports an optional hold without adding placeholder timing to other graph nodes', async () => {
    const { ctx, lead } = await setup([])
    const file = { kind: 'path', type: 'file', path: 'library.js' } as const
    const writer = await ctx.agentTeams.createTask(lead, { subject: 'Build', description: 'Build library', writes: [file] })
    await ctx.agentTeams.updateTask(lead, { action: 'claim', taskId: writer.id, expectedRevision: 1 })
    await ctx.agentTeams.createTask(lead, { subject: 'Check', description: 'Check exports', reads: [file] })
    const view = ctx.agentTeams.graph(lead, { taskId: writer.id })
    const hold = {
      resource: brandString<TeamResourceId>('path:library.js'), heldMs: 700, oldestWaitMs: 350,
      waiterMs: 350, waiting: 1, reviewed: true,
    }
    const reviewed = { ...view, tasks: view.tasks.map(node => node.id === writer.id ? { ...node, hold } : node) }
    vi.spyOn(ctx.agentTeams, 'graph').mockReturnValueOnce(reviewed)
    const args = { task_id: writer.id }
    expect(JSON.parse(text(await execute(ctx, lead, 'team_graph', args)))).toEqual(reviewed)
    const ordinary = await execute(ctx, lead, 'team_graph', args)
    expect(JSON.parse(text(ordinary))).toEqual(view)
    expect(text(ordinary)).not.toContain('"hold":')
  })

  it('previews a narrower active grant separately from yielding without taking it away from the owner', async () => {
    const { ctx, lead } = await setup(['hang'])
    const activation = await spawn(ctx, lead, 'worker', 'wait')
    const worker = await waitRunning(ctx, activation.childId)
    const file = { kind: 'path', type: 'file', path: 'library.js' } as const
    const tests = { ...file, path: 'library.test.js' }
    const work = await ctx.agentTeams.createTask(worker, { subject: 'Build', description: 'Build and test', writes: [file, tests] })
    const active = await ctx.agentTeams.updateTask(worker, { action: 'claim', taskId: work.id, expectedRevision: 1 })
    const reader = await ctx.agentTeams.createTask(lead, { subject: 'Check', description: 'Check exports', reads: [file] })
    const change = { task_id: work.id, expected_revision: active.revision, writes: [tests] }
    const plan = (fields: object, apply = false) => execute(ctx, lead, 'team_graph_plan', { changes: [fields], apply })
    const continuing = { ...change, keep_running: true }
    expect(JSON.parse(text(await plan(continuing)))).toMatchObject({
      applied: false, before: { running: 1, ready: 0 }, after: { running: 1, ready: 1 }, gainedReady: [reader.id],
      retryableEdits: [], reblockedEdits: [],
    })
    expect(JSON.parse(text(await plan(change)))).toMatchObject({ applied: false, after: { running: 0, ready: 2 } })
    const blocked = { name: 'TeamError', code: 'TEAM_TASK_BLOCKED' }
    expect((await plan(continuing, true)).error?.info).toEqual(blocked)
    expect((await plan({ ...continuing, task_id: reader.id, expected_revision: reader.revision })).error?.info).toEqual(blocked)
    expect((await plan({ ...change, keep_running: 'yes' })).error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(ctx.agentTeams.getTask(lead, work.id)).toEqual(active)
    expect(ctx.agentTeams.getTask(lead, reader.id).ready).toBe(false)
    const released = await execute(ctx, worker, 'team_task_update', { ...change, action: 'edit', output: 'Library ready' })
    expect(JSON.parse(text(released))).toMatchObject({ status: 'in_progress', writes: [tests] })
    expect(ctx.agentTeams.getTask(lead, reader.id).ready).toBe(true)
    await activation.dispose()
    await waitNoAgent(ctx, activation.childId)
  })

  it('lets a worker preview a new producer dependency and yield its assignment for redispatch', async () => {
    const { ctx, lead } = await setup(['hang'])
    const childActivation = await spawn(ctx, lead, 'worker', 'wait')
    const worker = await waitRunning(ctx, childActivation.childId)
    const file = { kind: 'path', type: 'file', path: 'generated.js' } as const
    const writer = await ctx.agentTeams.createTask(worker, { subject: 'Compile', description: 'Generate code', writes: [file] })
    const task = await ctx.agentTeams.createTask(worker, { subject: 'Test', description: 'Check generated code' })
    await ctx.agentTeams.updateTask(worker, { taskId: task.id, expectedRevision: task.revision, action: 'claim' })
    const changes = [{ task_id: task.id, expected_revision: 2, reads: [file] }]
    const preview = await execute(ctx, worker, 'team_graph_plan', { changes })
    expect(JSON.parse(text(preview))).toMatchObject({ applied: false, after: { ready: 1 } })
    const denied = await execute(ctx, worker, 'team_graph_plan', { changes, apply: true })
    expect(denied.error?.info).toEqual({ name: 'TeamError', code: 'TEAM_LEAD_REQUIRED' })
    const yielded = await execute(ctx, worker, 'team_task_update', {
      ...changes[0], action: 'yield', output: 'Resume tests once the code generator completes.',
    })
    expect(JSON.parse(text(yielded))).toMatchObject({ status: 'pending', revision: 3, resourceBlockedBy: [writer.id] })
    await childActivation.dispose()
    await waitNoAgent(ctx, childActivation.childId)
  })

  it('accepts version selection only on reads', async () => {
    const { ctx, lead } = await setup([])
    const file = { kind: 'path', type: 'file', path: 'catalog.js', version: 'current' }
    const args = { subject: 'Review', description: 'Check exports' }
    const rejected = await execute(ctx, lead, 'team_task_create', { ...args, reads: [], writes: [file] })
    expect(rejected.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    const created = await execute(ctx, lead, 'team_task_create', { ...args, reads: [file], writes: [] })
    expect(JSON.parse(text(created))).toMatchObject({ reads: [file] })
    const listed = await execute(ctx, lead, 'team_resource_get', { id: 'path:catalog.js' })
    expect((JSON.parse(text(listed)) as TeamResourceView).resource).not.toHaveProperty('version')
  })

  it('reports shared access, denied upgrades and the release of the last reader through graph tools', async () => {
    const { ctx, lead } = await setup(['hang'])
    const activation = await spawn(ctx, lead, 'worker', 'wait')
    const worker = await waitRunning(ctx, activation.childId)
    const resource = { kind: 'path', type: 'file', path: 'shared.js' } as const
    const graph = async () => JSON.parse(text(await execute(ctx, lead, 'team_graph', { resource }))) as TeamGraphView
    const claim = async (caller: Agent, subject: string) => {
      const task = await ctx.agentTeams.createTask(caller, { subject, description: subject })
      await ctx.agentTeams.updateTask(caller, { action: 'claim', taskId: task.id, expectedRevision: 1 })
      const edit = { task_id: task.id, action: 'edit', expected_revision: 2, reads: [resource] }
      const added = await execute(ctx, caller, 'team_task_update', edit)
      expect(JSON.parse(text(added))).toMatchObject({ revision: 3, reads: [resource] })
      return { task_id: task.id, action: 'edit', expected_revision: 3 }
    }
    const first = await claim(lead, 'Review')
    const second = await claim(worker, 'Check exports')
    expect(await graph()).toMatchObject({ edges: [], tasks: [{ access: 'read' }, { access: 'read' }] })
    const upgrade = { ...second, reads: [], writes: [resource] }
    const denied = await execute(ctx, worker, 'team_task_update', { ...upgrade, wait_for_resources: false })
    expect(denied.error?.info).toEqual({ name: 'TeamError', code: 'TEAM_RESOURCE_CONFLICT' })
    expect(await graph()).toMatchObject({
      tasks: [{ access: 'read' }, { access: 'read', request: 'write', revision: 3 }],
      edges: [{ from: first.task_id, to: second.task_id, reason: 'request' }],
    })
    const pending = execute(ctx, worker, 'team_task_update', upgrade)
    await vi.waitFor(() => { expect(ctx.subagents.capacityOf(lead).running).toBe(0) })
    expect(await graph()).toMatchObject({ tasks: [{ access: 'read' }, { request: 'write', suspended: true }] })
    await execute(ctx, lead, 'team_task_update', { ...first, reads: [] })
    const granted = await pending
    expect(ctx.subagents.capacityOf(lead).running).toBe(1)
    expect(JSON.parse(text(granted))).toMatchObject({ writes: [resource], revision: 4 })
    expect(await graph()).toMatchObject({ edges: [], tasks: [{ access: 'write' }] })
    await activation.dispose()
    await waitNoAgent(ctx, activation.childId)
  })

  it('adapts task CAS operations and waits to canonical JSON', async () => {
    const { ctx, lead } = await setup(['hang'])
    const childActivation = await spawn(ctx, lead, 'json-worker', 'wait')
    const childId = childActivation.childId
    const child = await waitRunning(ctx, childId)

    const created = await execute(ctx, lead, 'team_task_create', { reads: [],
      subject: 'tool task',
      description: 'created through tool',
      blocked_by: [],
      writes: [{ kind: 'path', type: 'directory', path: 'src/team' }],
    })
    // Every Team result reaches the model as compact JSON: indentation would
    // spend tokens on every task and wait result without adding meaning.
    expect(text(created)).toBe(JSON.stringify(JSON.parse(text(created))))
    const task = JSON.parse(text(created)) as { id: string; revision: number }
    const listed = await execute(ctx, child, 'team_task_list', { ready: true, limit: 1 })
    expect(JSON.parse(text(listed))).toMatchObject({ tasks: [{ id: task.id, ready: true }] })
    const read = await execute(ctx, child, 'team_task_get', { task_id: task.id })
    expect(JSON.parse(text(read))).toMatchObject({ id: task.id, revision: 1 })
    const claimed = await execute(ctx, child, 'team_task_update', {
      task_id: task.id,
      expected_revision: task.revision,
      action: 'claim',
    })
    expect(JSON.parse(text(claimed))).toMatchObject({ status: 'in_progress', owner: 'agent-1' })
    const stale = await execute(ctx, lead, 'team_task_update', {
      task_id: task.id,
      expected_revision: task.revision,
      action: 'delete',
    })
    expect(stale.isError).toBe(true)
    expect(text(stale)).toContain('stale team task')

    lead.inbox.clear()
    const { result: wait } = await startWait(ctx, lead)
    let returned = false
    void wait.then(() => { returned = true })
    const completed = await execute(ctx, child, 'team_task_update', {
      task_id: task.id, expected_revision: 2, action: 'complete',
    })
    expect(completed.isError).toBe(false)
    expect(returned).toBe(false)
    expect(lead.inbox.nextStep).toHaveLength(0)
    lead.inject(createUserMessage({ content: [{ type: 'text', text: 'task is ready' }], source: { kind: 'user' } }))
    expect(JSON.parse(text(await wait))).toEqual({ timedOut: false })

    await childActivation.dispose()
    await waitNoAgent(ctx, childId)
  })

  it('reports why a claim is blocked without changing the task revision', async () => {
    const { ctx, lead } = await setup([])
    const blocker = await ctx.agentTeams.createTask(lead, { subject: 'blocker', description: 'blocker' })
    const task = await ctx.agentTeams.createTask(lead, { subject: 'dependent', description: 'dependent', blockedBy: [blocker.id] })
    const blocked = await execute(ctx, lead, 'team_task_update', { task_id: task.id, expected_revision: task.revision, action: 'claim' })
    expect(blocked.isError).toBe(true)
    expect(blocked.error?.info).toEqual({ name: 'TeamError', code: 'TEAM_TASK_BLOCKED' })
    expect(text(blocked)).toContain('has unfinished dependencies; complete them before claiming')
    expect(ctx.agentTeams.getTask(lead, task.id).revision).toBe(task.revision)

    for (const action of ['claim', 'complete'] as const) {
      const current = ctx.agentTeams.getTask(lead, blocker.id)
      const updated = await ctx.agentTeams.updateTask(lead, { taskId: blocker.id, expectedRevision: current.revision, action })
      const rejected = await execute(ctx, lead, 'team_task_update', { task_id: blocker.id, expected_revision: updated.revision, action: 'claim' })
      expect(rejected.isError).toBe(true)
      expect(rejected.error?.info).toEqual({ name: 'TeamError', code: 'TEAM_TASK_BLOCKED' })
      expect(text(rejected)).toContain(`is ${updated.status}; claim requires pending`)
      expect(ctx.agentTeams.getTask(lead, blocker.id).revision).toBe(updated.revision)
    }
  })

  it('keeps omitted write scopes and clears explicit empty scopes on edit', async () => {
    const { ctx, lead } = await setup([])
    const task = await ctx.agentTeams.createTask(lead, {
      subject: 'Draft', description: 'Task to edit', writes: [{ kind: 'path', type: 'directory', path: 'src/team' }],
    })

    const edited = await execute(ctx, lead, 'team_task_update', {
      task_id: task.id, expected_revision: task.revision, action: 'edit', subject: 'Edited',
    })
    expect(edited.isError, text(edited)).toBe(false)
    const editedTask = JSON.parse(text(edited)) as { revision: number }
    expect(editedTask).toMatchObject({ subject: 'Edited', writes: [{ kind: 'path', type: 'directory', path: 'src/team' }] })

    const cleared = await execute(ctx, lead, 'team_task_update', {
      task_id: task.id, expected_revision: editedTask.revision, action: 'edit', writes: [],
    })
    expect(cleared.isError, text(cleared)).toBe(false)
    expect(JSON.parse(text(cleared))).toHaveProperty('writes', [])
    expect(editedTask).not.toHaveProperty('writeScopes')
    expect(editedTask).not.toHaveProperty('writeScopeWarnings')
  })

  it('adapts optional task filters, mutations, pagination, and default waiting', async () => {
    const { ctx, lead } = await setup(['hang'])
    const childActivation = await spawn(ctx, lead, 'fork-worker', 'stay active', 'fork')
    const childId = childActivation.childId
    await waitRunning(ctx, childId)

    const firstResult = await execute(ctx, lead, 'team_task_create', { reads: [], writes: [],
      subject: 'first', description: 'first task',
    })
    const secondResult = await execute(ctx, lead, 'team_task_create', { reads: [], writes: [],
      subject: 'second', description: 'second task',
    })
    const first = JSON.parse(text(firstResult)) as { id: string; revision: number }
    const second = JSON.parse(text(secondResult)) as { id: string; revision: number }
    const claimed = await execute(ctx, lead, 'team_task_update', {
      task_id: first.id, expected_revision: first.revision, action: 'claim',
    })
    const claim = JSON.parse(text(claimed)) as { revision: number }

    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', {
      status: 'in_progress', owner: lead.id, cursor: 0, limit: 1,
    })))).toMatchObject({ tasks: [{ id: first.id }] })
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', {
      unowned: true, limit: 1,
    })))).toMatchObject({ tasks: [{ id: second.id }] })
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', {
      cursor: 0, limit: 1,
    })))).toMatchObject({ nextCursor: 1 })
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', {
      cursor: 1,
    })))).not.toHaveProperty('nextCursor')
    expect(await execute(ctx, lead, 'team_task_list', { cursor: -1 })).toMatchObject({ isError: true, error: { info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } })
    expect(await execute(ctx, lead, 'team_task_list', { limit: 101 })).toMatchObject({ isError: true, error: { info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } })

    const edited = await execute(ctx, lead, 'team_task_update', {
      task_id: first.id,
      expected_revision: claim.revision,
      action: 'edit',
      subject: 'edited',
      description: 'edited description',
      writes: [{ kind: 'path', type: 'directory', path: 'src/team' }],
    })
    const edit = JSON.parse(text(edited)) as { revision: number }
    const dependencies = await execute(ctx, lead, 'team_task_update', {
      task_id: first.id,
      expected_revision: edit.revision,
      action: 'set_dependencies',
      blocked_by: [second.id],
    })
    expect(dependencies.isError).toBe(false)
    const dependency = JSON.parse(text(dependencies)) as { revision: number }
    expect((await execute(ctx, lead, 'team_task_update', {
      task_id: first.id,
      expected_revision: dependency.revision,
      action: 'reassign',
      owner: childId,
    })).isError).toBe(true)

    const child = ctx.agents.get(childId)!
    child.inbox.clear()
    const { result: wait } = await startWait(ctx, child)
    let returned = false
    void wait.then(() => { returned = true })
    const created = await execute(ctx, lead, 'team_task_create', { reads: [], writes: [], subject: 'queued work', description: 'await explicit assignment' })
    expect(created.isError).toBe(false)
    expect(returned).toBe(false)
    expect(child.inbox.nextStep).toHaveLength(0)
    child.inject(createUserMessage({ content: [{ type: 'text', text: 'read the task board' }], source: { kind: 'user' } }))
    expect(JSON.parse(text(await wait))).toEqual({ timedOut: false })

    await childActivation.dispose()
    await waitNoAgent(ctx, childId)
  })

  it('distinguishes an agent named unowned from tasks without an owner', async () => {
    const { ctx, lead } = await setup(['hang'])
    const child = await ctx.subagents.startActivation({
      provider: 'spawn', name: 'unowned', label: 'Worker', parent: lead,
      prompt: [{ type: 'text', text: 'wait' }], signal: SIGNAL, delivery: 'caller',
    })
    await waitRunning(ctx, child.childId)
    const assigned = await ctx.agentTeams.createTask(lead, { subject: 'Assigned', description: 'Owned work' })
    const pending = await ctx.agentTeams.createTask(lead, { subject: 'Pending', description: 'Unowned work' })
    const result = await execute(ctx, lead, 'team_task_update', {
      task_id: assigned.id, expected_revision: assigned.revision, action: 'reassign', owner: 'unowned',
    })
    expect(result.isError, text(result)).toBe(false)
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', { owner: 'unowned' })))).toMatchObject({ tasks: [{ id: assigned.id }] })
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', { unowned: true })))).toMatchObject({ tasks: [{ id: pending.id }] })
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', { unowned: false })))).toMatchObject({ tasks: [{ id: assigned.id }] })
    expect(await execute(ctx, lead, 'team_task_list', { owner: 'unowned', unowned: true })).toMatchObject({ isError: true, error: { info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } })
    await child.dispose()
  })

  it('reads and edits saved owner names without traversing descendant Sessions', async () => {
    const { ctx, lead } = await setup([])
    const created = await ctx.agentTeams.createTask(lead, { subject: 'Review', description: 'Saved ownership' })
    const { ready: _ready, ...saved } = created
    lead.session.append('team/task', {
      version: 2, teamId: brandString<TeamId>(lead.id),
      task: { ...saved, writeScopes: [], revision: 2, ownerId: brandString<SessionId>('cold-worker'), ownerName: 'reviewer/checker' },
    })
    const lookup = vi.spyOn(ctx.subagents, 'listDescendants').mockRejectedValue(new Error('catalog unavailable'))
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_get', { task_id: created.id })))).toMatchObject({ owner: 'reviewer/checker' })
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', {})))).toMatchObject({ tasks: [{ owner: 'reviewer/checker' }] })
    const edited = await execute(ctx, lead, 'team_task_update', {
      task_id: created.id, expected_revision: 2, action: 'edit', subject: 'Edited',
    })
    expect(edited.isError, text(edited)).toBe(false)
    expect(JSON.parse(text(edited))).toMatchObject({ subject: 'Edited', owner: 'reviewer/checker' })
    expect(lookup).not.toHaveBeenCalled()
  })

  it('names a historical task owner by its Session id', async () => {
    const { ctx, lead } = await setup([])
    const task = await ctx.agentTeams.createTask(lead, { subject: 'Review', description: 'Read old ownership' })
    const { ready: _ready, ...saved } = task
    lead.session.append('team/task', {
      version: 2, teamId: brandString<TeamId>(lead.id),
      task: { ...saved, writeScopes: [], revision: 2, ownerId: brandString<SessionId>('missing-worker') },
    })
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_get', { task_id: task.id }))))
      .toMatchObject({ owner: 'missing-worker' })
  })

  it('edits a task whose historical owner is outside the readable catalogs', async () => {
    const { ctx, lead } = await setup([])
    const created = await ctx.agentTeams.createTask(lead, { subject: 'Review', description: 'Read old ownership' })
    const { ready: _ready, ...saved } = created
    lead.session.append('team/task', {
      version: 2, teamId: brandString<TeamId>(lead.id),
      task: { ...saved, writeScopes: [], revision: 2, ownerId: brandString<SessionId>('unobserved-worker') },
    })
    lead.session.append('subagent/catalog', {
      version: 0, childId: brandString<SessionId>('unreadable-branch'), childCreatedAt: 1,
      mode: 'continuable', label: 'Historical branch',
    })
    const task = ctx.agentTeams.getTask(lead, created.id)
    const result = await execute(ctx, lead, 'team_task_update', {
      task_id: task.id, expected_revision: task.revision, action: 'edit', subject: 'Edited',
    })
    expect(result.isError).toBe(false)
    expect(JSON.parse(text(result))).toMatchObject({ subject: 'Edited', owner: 'unobserved-worker' })
    expect(ctx.agentTeams.getTask(lead, task.id)).toMatchObject({ subject: 'Edited', revision: task.revision + 1 })
    expect(lead.session.ownEvents().filter(event => event.type === 'team/task')).toHaveLength(3)
  })

  it.each([false, true])('rejects historical roster assignments without a readable continuable target (cataloged: %s)', async (cataloged) => {
    const { ctx, lead } = await setup([])
    const id = brandString<SessionId>('historical-worker')
    for (const phase of ['provisioning', 'active'] as const) lead.session.append('team/member', {
      version: 2, teamId: brandString<TeamId>(lead.id),
      member: { id, name: 'old-name', description: 'historical member', provider: 'spawn', context: 'fresh', phase },
    })
    if (cataloged) lead.session.append('subagent/catalog', { version: 0, childId: id, childCreatedAt: 1, mode: 'continuable', label: 'Old child' })
    const created = await ctx.agentTeams.createTask(lead, { subject: 'Review', description: 'Review history' })
    expect((await execute(ctx, lead, 'team_task_update', {
      task_id: created.id, expected_revision: created.revision, action: 'reassign',
      owner: id,
    })).isError).toBe(true)
    expect((await execute(ctx, lead, 'send_message', { agent: id, message: 'hello' })).isError).toBe(true)
    expect((await execute(ctx, lead, 'team_task_update', {
      task_id: created.id, expected_revision: 2, action: 'reassign', owner: 'missing',
    })).isError).toBe(true)
  })

  it('removes and reinstalls every Team registration across plugin HMR without stopping the child', async () => {
    const { ctx, lead, fiber } = await setup(['hang'])
    const childActivation = await spawn(ctx, lead, 'hmr-worker', 'wait')
    const childId = childActivation.childId
    const child = await waitRunning(ctx, childId)

    await fiber.dispose()
    for (const agent of [lead, child]) {
      const assembled = await assembly(ctx, agent)
      expect(teamTools(assembled)).toEqual([])
      expect(assembled.contexts.some(context => context.name === 'team:identity')).toBe(false)
    }
    expect(ctx.agents.get(childId)).toBe(child)

    const replacement = await ctx.plugin(toolTeam)
    for (const agent of [lead, child]) {
      const assembled = await assembly(ctx, agent)
      expect(teamTools(assembled)).toEqual(TEAM_TOOLS)
      expect(assembled.contexts.filter(context => context.name === 'subagent:identity')).toHaveLength(1)
      expect(renderContextSnapshot(assembled)).toContain(agent === lead ? leadIdentity(lead) : agentIdentity('agent-1'))
    }
    expect(child.status).toBe('running')
    await childActivation.dispose()
    await waitNoAgent(ctx, childId)
    await replacement.dispose()
  })

  it('installs tools once when the plugin activates as Agent creation dispatch begins', async () => {
    const { ctx, lead, fiber } = await setup([])
    await fiber.dispose()
    const id = brandString<SessionId>('install-during-publication')
    const stop = ctx.on('internal/dispatch', (_type, name) => {
      if (name === 'agent/created' && ctx.agents.get(id) !== undefined) toolTeam.apply(ctx)
    })
    try {
      const child = await ctx.agents.create({
        sessionId: id, agentOptions: { provider: 'mock', model: 'mock' },
        meta: { origin: 'subagent', parentSession: lead.id },
        setup: (_ctx, agent) => { bindSubagentActivation(ctx, agent, lead) },
      })
      expect(teamTools(await assembly(ctx, child.agent))).toEqual(TEAM_TOOLS)
      const created = await execute(ctx, child.agent, 'team_task_create', { reads: [], writes: [],
        subject: 'installed once', description: 'created during the publication overlap',
      })
      expect(created.isError).toBe(false)
      expect(JSON.parse(text(created))).toMatchObject({ id: 'task-1', revision: 1 })
      await child.dispose()
    } finally {
      stop()
    }
  })

  it('leaves all current waits pending when tasks change', async () => {
    const { ctx, lead, adapter } = await setup([])
    const child = await ctx.agents.create({
      sessionId: brandString<SessionId>('waiting-child'), agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: lead.id },
      setup: (_ctx, agent) => { bindSubagentActivation(ctx, agent, lead) },
    })
    const unrelated = await ctx.agents.create({
      sessionId: brandString<SessionId>('unrelated-root'), agentOptions: { provider: 'mock', model: 'mock' },
    })
    vi.useFakeTimers()
    const first = await startWait(ctx, lead)
    const second = await startWait(ctx, lead)
    const descendant = await startWait(ctx, child.agent)
    const separate = await startWait(ctx, unrelated.agent)
    const committed = await execute(ctx, lead, 'team_task_create', { reads: [], writes: [], subject: 'committed', description: 'persist shared work' })
    expect(committed.isError).toBe(false)
    expect(vi.getTimerCount()).toBe(4)
    for (const agent of [lead, child.agent, unrelated.agent]) {
      expect(agent.inbox.nextStep).toHaveLength(0)
      expect(agent.inbox.nextTurn).toHaveLength(0)
      expect(agent.status).toBe('idle')
    }
    expect(adapter.requests).toHaveLength(0)
    const later = await startWait(ctx, lead)
    await vi.advanceTimersByTimeAsync(10_000)
    for (const result of await Promise.all([first.result, second.result, descendant.result, separate.result, later.result])) {
      expect(result).toMatchObject({ isError: false, value: { timedOut: true } })
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps waiting across Team mode changes until its own inbox receives input', async () => {
    const { ctx, lead, adapter } = await setup([])
    vi.useFakeTimers()
    const waiting = await startWait(ctx, lead)
    let returned = false
    void waiting.result.then(() => { returned = true })
    for (const enabled of [false, true]) {
      await ctx.agentTeams.setEnabled(lead, enabled)
      expect(lead.inbox.nextStep).toHaveLength(0)
      expect(lead.inbox.nextTurn).toHaveLength(0)
      expect(lead.status).toBe('idle')
      expect(returned).toBe(false)
    }
    expect(adapter.requests).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(returned).toBe(false)
    lead.inject(createUserMessage({ content: [{ type: 'text', text: 'read the task board' }], source: { kind: 'user' } }))
    expect(await waiting.result).toMatchObject({ isError: false, value: { timedOut: false } })
  })

  it('keeps waiting across successful and failed task flushes', async () => {
    const { ctx, lead } = await setup([])
    vi.useFakeTimers()
    const flush = ctx.sessions.flush.bind(ctx.sessions)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    vi.spyOn(ctx.sessions, 'flush').mockImplementationOnce(async (session) => {
      entered.resolve(undefined)
      await release.promise
      return await flush(session)
    })
    const waiting = await startWait(ctx, lead)
    let returned = false
    void waiting.result.then(() => { returned = true })
    const creating = execute(ctx, lead, 'team_task_create', { reads: [], writes: [], subject: 'committed', description: 'wait for flush' })
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(9_999)
      expect(returned).toBe(false)
    } finally {
      release.resolve(undefined)
      expect((await creating).isError).toBe(false)
    }
    await vi.advanceTimersByTimeAsync(1)
    expect(await waiting.result).toMatchObject({ isError: false, value: { timedOut: true } })
    const afterCommit = await startWait(ctx, lead)
    vi.spyOn(ctx.sessions, 'flush').mockRejectedValueOnce(new Error('storage unavailable'))
    const failed = await execute(ctx, lead, 'team_task_create', { reads: [], writes: [], subject: 'failed', description: 'flush fails' })
    expect(failed.isError).toBe(true)
    expect(text(failed)).toContain('task "task-2" revision 1 is visible, but persistence was not confirmed')
    expect(text(failed)).toContain('read the task before retrying')
    expect(ctx.agentTeams.listTasks(lead).map(task => task.subject)).toEqual(['committed', 'failed'])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await afterCommit.result).toMatchObject({ isError: false, value: { timedOut: true } })
  })

  it('records only confirmed local mutations and keeps a partial patch even when the tool fails', async () => {
    const { ctx, lead, fiber } = await setup([], true, true)
    const base = ctx.workingDirectory.get(lead.session)
    const file = await ctx.fs.resolve('reported.txt', { cwd: base })
    const outside = await ctx.fs.resolve('../other.txt', { cwd: base })
    const present = { kind: 'present', version: FsVersion('file version') } as const
    const resource = { kind: 'path', type: 'file', path: 'reported.txt' }
    const record = vi.spyOn(ctx.agentTeams, 'recordWrites').mockResolvedValue(undefined)
    ctx.tools.register(defineContentToolFixture({
      name: 'str_replace_editor',
      description: 'Observe the result of a local editor command',
      parameters: { command: { type: 'string', required: true } },
      async execute({ command }, exec) {
        ctx.emit('fs/observed', file, command === 'insert' ? { kind: 'absent' } : present, exec)
        ctx.emit('fs/observed', outside, present, exec)
        return [{ type: 'text', text: 'Editor result' }]
      },
    }))
    ctx.tools.register(defineContentToolFixture({
      name: 'apply_patch',
      description: 'Report a committed deletion before a later operation fails',
      parameters: {},
      async execute(_args, exec) {
        ctx.emit('fs/observed', file, { kind: 'absent' }, exec)
        throw new Error('second change failed')
      },
    }))
    const editor = (command: string) => execute(ctx, lead, 'str_replace_editor', { command })
    await editor('view')
    await editor('insert')
    expect(record).not.toHaveBeenCalled()
    await editor('str_replace')
    expect(record).toHaveBeenCalledExactlyOnceWith(lead, [{ resource }])
    expect(await execute(ctx, lead, 'apply_patch', {})).toMatchObject({ isError: true })
    expect(record).toHaveBeenLastCalledWith(lead, [{ resource, deleted: true }])
    const warning = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    record.mockRejectedValueOnce(new Error('write log unavailable'))
    const result = await editor('create')
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('Editor result')
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('write log unavailable'))
    await ctx.agentTeams.setEnabled(lead, false)
    await editor('create')
    await ctx.agentTeams.setEnabled(lead, true)
    await fiber.dispose()
    await editor('create')
    expect(record).toHaveBeenCalledTimes(3)
  })

  it('rolls back plugin registrations after a global tool collision', async () => {
    const { ctx, lead, fiber } = await setup([])
    await fiber.dispose()
    ctx.tools.register(defineContentToolFixture({
      name: 'team_task_create',
      description: 'intentional collision',
      parameters: {},
      async execute() { return [{ type: 'text', text: 'collision' }] },
    }))

    const failure: unknown = await ctx.plugin(toolTeam).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(ToolCompositionError)
    expect(failure).toMatchObject({
      code: 'INVALID_TOOL_COMPOSITION',
      message: expect.stringContaining('tool "team_task_create" has several definitions') as string,
    })
    const assembled = await assembly(ctx, lead)
    expect(teamTools(assembled)).toEqual(['team_task_create'])
    expect(assembled.contexts.some(context => context.name === 'team:identity')).toBe(false)
  })

  it('applies directly without configuration and rejects removed configuration keys', async () => {
    const { ctx, lead, fiber } = await setup([])
    await fiber.dispose()
    for (const key of ['interrupt', 'freshProvider', 'forkProvider']) {
      expect(() => { toolTeam.apply(ctx, { [key]: 'x' }) }).toThrow(`${key} is no longer supported`)
    }
    toolTeam.apply(ctx)
    expect(teamTools(await assembly(ctx, lead))).toEqual(TEAM_TOOLS)
  })

  it('switches tools and guidance for one tree while preserving tasks and ordinary subagents', async () => {
    const { ctx, lead } = await setup(['hang'], false)
    const other = await ctx.agents.create({ sessionId: brandString<SessionId>('other-root'), agentOptions: { provider: 'mock', model: 'mock' } })
    const child = await waitRunning(ctx, (await spawn(ctx, lead, 'ordinary-child', 'work')).childId)
    for (const agent of [lead, child, other.agent]) expect(teamTools(await assembly(ctx, agent))).toEqual([])
    await ctx.agentTeams.setEnabled(lead, true)
    for (const agent of [lead, child]) expect(teamTools(await assembly(ctx, agent))).toEqual(TEAM_TOOLS)
    expect(teamTools(await assembly(ctx, other.agent))).toEqual([])
    const task = await ctx.agentTeams.createTask(child, { subject: 'shared', description: 'retained' })
    await ctx.agentTeams.setEnabled(lead, false)
    for (const agent of [lead, child]) {
      const built = await assembly(ctx, agent)
      expect(teamTools(built)).toEqual([])
      expect(renderPrompt(built)).not.toContain('Agent Teams is available')
    }
    expect(ctx.agents.get(child.id)).toBe(child)
    expect(() => ctx.agentTeams.listTasks(child)).toThrow('enable Agent Teams')
    await ctx.agentTeams.setEnabled(lead, true)
    expect(ctx.agentTeams.listTasks(lead)).toEqual([task])
    ctx.subagents.interruptByUser(child.id)
    await waitNoAgent(ctx, child.id)
    await other.dispose()
  })

  it.each(['disabled', 'unloaded'])('updates model requests when Team is enabled then %s within a turn', async (ending) => {
    const { ctx, lead, adapter, fiber } = await setup([
      toolCallResponse('before-team', 'list_agents', {}),
      toolCallResponse('with-team', 'list_agents', {}),
      textResponse('ordinary work continues'),
    ], false)
    ctx.on('tools/execute', async (exec, next) => {
      const result = await next()
      if (exec.callId === 'before-team') await ctx.agentTeams.setEnabled(lead, true)
      else if (ending === 'disabled') await ctx.agentTeams.setEnabled(lead, false)
      else await fiber.dispose()
      return result
    })

    await runTurn(lead, 'Inspect agents while switching Team on and off.')

    expect(adapter.requests).toHaveLength(3)
    const ordinaryTools = adapter.requests[0]!.tools
    for (const [index, request] of adapter.requests.entries()) {
      const enabled = index === 1
      const tools = request.tools ?? []
      expect(tools.filter(tool => TEAM_TOOLS.includes(tool.name)).map(tool => tool.name).sort())
        .toEqual(enabled ? TEAM_TOOLS : [])
      expect(tools.filter(tool => ![...TEAM_TOOLS, ...controls].includes(tool.name))).toEqual(ordinaryTools)
      const system = request.messages.findLast(message => message.source?.kind === 'system-prompt'
        && message.source.sections?.some(section => section.name === 'team:policy'))
      const source = system?.source
      const section = source?.kind === 'system-prompt' ? source.sections?.find(section => section.name === 'team:policy') : undefined
      if (index === 0) expect(section).toBeUndefined()
      else if (index === 2 && ending === 'unloaded') expect(section?.state).toBe('retired')
      else expect(section?.state).toBe('active')
      const prompt = system?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') ?? ''
      expect(prompt.includes('Agent Teams is available')).toBe(enabled)
      expect(prompt.includes('Declare narrow workspace-relative files or directories in reads and writes')).toBe(enabled)
      if (index === 2) {
        if (ending === 'unloaded') expect(prompt).toBe('The shared task board is no longer available. Its instructions no longer apply.')
        else {
          expect(prompt.trim()).toBe('The earlier instructions from team:policy no longer apply.')
          expect(system?.content[section!.contentIndex!]).toEqual({ type: 'text', text: '' })
        }
      }
      expect(runtimeContextText(request)).toContain(leadIdentity(lead))
      const contexts = request.messages.findLast(message => message.source?.kind === 'runtime-context')?.source
      const initial = adapter.requests[0]!.messages.findLast(message => message.source?.kind === 'runtime-context')?.source
      expect(contexts).toEqual(initial)
    }
  })

  it('keeps tools consistent with an appended selection if flushing fails, and permits retry', async () => {
    const { ctx, lead } = await setup([], false)
    const failure = new Error('storage unavailable')
    vi.spyOn(ctx.sessions, 'flush').mockRejectedValueOnce(failure)
    await expect(ctx.agentTeams.setEnabled(lead, true)).rejects.toBe(failure)
    expect(teamTools(await assembly(ctx, lead))).toEqual(TEAM_TOOLS)
    await ctx.agentTeams.setEnabled(lead, true)
    expect(lead.session.ownEvents().filter(event => event.type === 'team/mode')).toHaveLength(1)
  })

  it('finishes an admitted task mutation after Team is disabled', async () => {
    const { ctx, lead } = await setup([])
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const flush = ctx.sessions.flush.bind(ctx.sessions)
    vi.spyOn(ctx.sessions, 'flush').mockImplementationOnce(async (session) => {
      entered.resolve(undefined)
      await release.promise
      return await flush(session)
    })
    const creating = execute(ctx, lead, 'team_task_create', { reads: [], writes: [], subject: 'started', description: 'finishes after off' })
    await entered.promise
    const disabling = ctx.agentTeams.setEnabled(lead, false)
    try {
      expect(ctx.agentTeams.isEnabled(lead)).toBe(false)
      await disabling
      const built = await assembly(ctx, lead)
      expect(teamTools(built)).toEqual([])
      expect(renderPrompt(built)).not.toContain('Agent Teams is available')
      expect(renderContextSnapshot(built)).toContain(leadIdentity(lead))
    } finally {
      release.resolve(undefined)
      await Promise.allSettled([creating, disabling])
    }
    const result = await creating
    expect(result.isError).toBe(false)
    expect(JSON.parse(text(result))).toMatchObject({ subject: 'started' })
    await ctx.agentTeams.setEnabled(lead, true)
    expect(ctx.agentTeams.listTasks(lead)).toEqual([expect.objectContaining({ subject: 'started' })])
  })

  it('reads Team mode for prompts independently of tool restrictions', async () => {
    const { ctx, lead } = await setup([])
    lead.ctx.tools.restrict({ deny: TEAM_TOOLS })
    const built = await assembly(ctx, lead)
    expect(teamTools(built)).toEqual([])
    expect(renderPrompt(built)).toContain('Agent Teams is available')
    expect(renderContextSnapshot(built)).toContain(leadIdentity(lead))
    await ctx.agentTeams.setEnabled(lead, false)
    const disabled = await assembly(ctx, lead)
    expect(renderPrompt(disabled)).not.toContain('Agent Teams is available')
    expect(renderContextSnapshot(disabled)).toContain(leadIdentity(lead))
  })

  it('keeps step declarations stable while calls follow the current mode', async () => {
    const { ctx, lead } = await setup([], false)
    const disabled = ToolStep.capture(ctx.tools, lead)
    await ctx.agentTeams.setEnabled(lead, true)
    const enabled = ToolStep.capture(ctx.tools, lead)
    const input = {
      agent: lead, name: 'team_task_list', arguments: {}, signal: SIGNAL,
      callId: brandString<ToolCallId>('admitted-before-mode-change'),
    }
    expect((await executeToolFixture(ctx, { ...input, toolStep: disabled })).error?.info?.code).toBe('UNKNOWN_TOOL')
    expect((await executeToolFixture(ctx, { ...input, toolStep: enabled })).isError).toBe(false)
    await ctx.agentTeams.setEnabled(lead, false)
    expect(enabled.declarations.map(tool => tool.name)).toEqual(expect.arrayContaining(TEAM_TOOLS))
    // Turning Team off removes the tools for the Agent, so a call of the earlier step no longer resolves.
    expect((await executeToolFixture(ctx, { ...input, toolStep: enabled })).error?.info?.code).toBe('UNKNOWN_TOOL')
    expect((await execute(ctx, lead, 'team_task_list', {})).error?.info?.code).toBe('UNKNOWN_TOOL')
  })

  it('installs Team scope before a cold-resumed teammate request', async () => {
    const { ctx, lead, adapter } = await setup([textResponse('first'), textResponse('lead received settlement'), 'hang'])
    const childActivation = await spawn(ctx, lead, 'cold-worker', 'finish once')
    const childId = childActivation.childId
    await waitNoAgent(ctx, childId)
    await vi.waitFor(() => {
      expect(adapter.requests.filter(request => request.sessionId === lead.id)).toHaveLength(1)
    })
    await lead.whenIdle()

    await ctx.subagents.sendMessage(lead, childId, [{ type: 'text', text: 'resume with Team scope' }], { signal: SIGNAL })
    const resumed = await waitRunning(ctx, childId)
    expect(teamTools(await assembly(ctx, resumed))).toEqual(TEAM_TOOLS)
    expect(renderContextSnapshot(await assembly(ctx, resumed))).toContain(agentIdentity('agent-1'))
    const childRequests = () => adapter.requests.filter(request => request.sessionId === childId)
    await vi.waitFor(() => { expect(childRequests()).toHaveLength(2) })
    const firstMessages = childRequests()[0]!.messages
    expect(childRequests()[1]!.messages.slice(0, firstMessages.length)).toEqual(firstMessages)
    await ctx.subagents.drainDescendants([lead])
    await waitNoAgent(ctx, childId)
  })

  it('keeps Team tools absent while an orphaned subagent continues ordinary work', async () => {
    const { ctx, lead, adapter } = await setup([
      textResponse('child done'), textResponse('parent received settlement'), textResponse('independent work done'),
    ])
    const parent = await ctx.agents.create({
      sessionId: brandString<SessionId>('temporary-parent'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const childActivation = await spawn(ctx, parent.agent, 'orphan', 'finish')
    const childId = childActivation.childId
    await waitNoAgent(ctx, childId)
    await vi.waitFor(() => { expect(adapter.requests.filter(request => request.sessionId === parent.agent.id)).toHaveLength(1) })
    await parent.agent.whenIdle()
    await parent.dispose()
    const orphan = await ctx.agents.resume({
      resumeSessionId: childId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const result = await execute(ctx, orphan.agent, 'team_task_list', {})
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('unknown tool')
    await runTurn(orphan.agent, 'continue ordinary work')
    const request = adapter.requests.findLast(request => request.sessionId === childId)!
    expect(teamTools(await assembly(ctx, orphan.agent))).toEqual([])
    expect(runtimeContextText(request)).not.toContain('You are a teammate in the Team')
    const source = request.messages.findLast(message => message.source?.kind === 'runtime-context')?.source
    if (source?.kind !== 'runtime-context' || source.form !== 'snapshot') throw new Error('expected runtime context snapshot')
    const identity = source.sections.find(section => section.name === 'subagent:identity')?.text
    expect(identity).toContain(`Your agent id is ${JSON.stringify(childId)}.`)
    expect(identity).toContain('Your subagent tree root is unavailable. Continue independent work;')
    expect(runtimeContextText(request)).not.toContain('To message other agents')
    expect(orphan.agent.session.ownEvents().some(event => event.type === 'assistant/message'
      && event.data.message.content.some(block => block.type === 'text' && block.text === 'independent work done'))).toBe(true)
    await ctx.agentTeams.setEnabled(lead, false)
    expect(teamTools(await assembly(ctx, orphan.agent))).toEqual([])
    await orphan.dispose()
  })

  it.each([
    new Error('root lookup failed'),
    new SubagentError('root lookup failed', 'CONTINUATION_UNAVAILABLE'),
  ])('propagates unexpected identity lookup failures: %s', async (failure) => {
    const { ctx, lead } = await setup([])
    vi.spyOn(ctx.subagents, 'rootOf').mockImplementation(() => { throw failure })
    await expect(assembly(ctx, lead)).rejects.toBe(failure)
    await expect(ctx.systemPrompt.assemble({ scope: lead, agent: lead })).rejects.toBe(failure)
  })

  it('fails Agent creation when reading the Team mode fails for a reason other than an unavailable root', async () => {
    const { ctx } = await setup([])
    const failure = new SubagentError('Team root data is unreadable', 'PERSISTENCE_UNAVAILABLE')
    vi.spyOn(ctx.subagents, 'rootOf').mockImplementation(() => { throw failure })
    await expect(ctx.agents.create({ sessionId: brandString<SessionId>('team-mode-unreadable') })).rejects.toBe(failure)
  })

  it('omits Team guidance when its root is unavailable', async () => {
    const { ctx, lead } = await setup([])
    const unavailable = (): never => { throw new SubagentError('Team root is unavailable', 'UNAUTHORIZED') }
    vi.spyOn(ctx.subagents, 'rootOf').mockImplementation(unavailable)
    vi.spyOn(ctx.subagents, 'namesOf').mockImplementation(unavailable)
    const context = renderContextSnapshot(await assembly(ctx, lead))
    expect(context).toContain('Your subagent tree root is unavailable. Continue independent work;')
    expect(context).not.toContain('You are a teammate in the Team')
  })

  it('fails safely without a calling Agent and has the function-plugin export shape', async () => {
    const { ctx } = await setup([])
    // An Agent-less direct batch resolves the unscoped view, which lists every Team tool.
    const validArguments: Record<string, object> = {
      team_graph: {},
      team_graph_plan: { changes: [{ task_id: 'task-1', expected_revision: 1, writes: [] }] },
      team_resource_get: { id: 'path:src' },
      team_resource_list: {},
      team_schedule_status: {},
      team_task_create: { reads: [], writes: [], subject: 'Plan', description: 'Plan the work' },
      team_task_get: { task_id: 'task-1' },
      team_task_list: {},
      team_task_update: { task_id: 'task-1', expected_revision: 1, action: 'claim' },
    }
    for (const name of TEAM_TOOLS) {
      const result = await executeModelToolFixture(ctx, {
        callId: brandString<ToolCallId>(`agentless-${name}`), name, arguments: validArguments[name], signal: SIGNAL,
      })
      expect(result.isError).toBe(true)
      expect(text(result)).toBe(`Error: ${name} requires a calling Agent`)
      expect(result.error?.info).toEqual({ name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' })
    }
    expect('default' in toolTeam).toBe(false)
    expect(toolTeam.name).toBe('tool-agent-team')
    expect(toolTeam.inject).toEqual(['agentTeams', 'subagents', 'tools', 'systemPrompt', 'agents'])
  })
})


describe('Lead-driven automatic work', () => {
  it('accepts a whole plan in one model response and dispatches only the independent producers', async () => {
    const file = (path: string) => ({ kind: 'path', type: 'file', path })
    const left = file('left.ts')
    const right = file('right.ts')
    const plan = [
      { subject: 'Left', reads: [], writes: [left] },
      { subject: 'Right', reads: [], writes: [right] },
      { subject: 'Combine', reads: [left, right], writes: [file('index.ts')] },
    ]
    const calls = plan.flatMap((task, index) => toolCallResponse('publish-' + String(index), 'team_task_create', {
      ...task, description: task.subject,
    }).filter(chunk => 'index' in chunk || index === plan.length - 1)
      .map(chunk => 'index' in chunk ? { ...chunk, index } : chunk))
    const { ctx, lead, adapter } = await setup([calls, textResponse('Plan published'), 'hang', 'hang'])
    await runTurn(lead, 'Plan two modules and an index')
    expect(adapter.requests).toHaveLength(2)
    const board = ctx.agentTeams
    const [a, b, c] = board.listTasks(lead)
    expect(board.listTasks(lead)).toMatchObject([
      { subject: 'Left', ready: true },
      { subject: 'Right', ready: true },
      { subject: 'Combine', ready: false, resourceBlockedBy: [a!.id, b!.id] },
    ])
    expect((await execute(ctx, lead, 'team_schedule_start', { goal: 'Publish both modules and their index' })).isError).toBe(false)
    await vi.waitFor(() => {
      expect(board.listTasks(lead).map(task => task.status)).toEqual(['in_progress', 'in_progress', 'pending'])
    })
    expect(board.getTask(lead, c!.id).resourceBlockedBy).toEqual([a!.id, b!.id])
    expect(ctx.subagents.capacityOf(lead).running).toBe(2)
    await board.schedule(lead, 'pause')
  })

  it('delivers one typed event with the selected strategy or returns inbox input without either', async () => {
    const { ctx, lead } = await setup([])
    const taskId = TeamTaskId('task-1')
    const other = TeamTaskId('task-2')
    const resource = brandString<TeamResourceId>('path:shared.ts')
    const signals: TeamLeadSignal[] = [
      { kind: 'milestone_completed', milestone: 'Design' },
      { kind: 'resource_cycle', taskIds: [taskId, other] },
      { kind: 'write_hotspot', resource, writers: [taskId, other] },
      { kind: 'task_failed', taskId },
      { kind: 'worker_escalation', taskId, reason: 'No agreement', conflicts: [{ taskId: other, resource, owner: 'worker', access: 'write' }] },
      { kind: 'resource_hold_review', taskId, minMs: 50, budgetMs: 150, availableSlots: 2, unlocks: 1,
        hold: { resource, heldMs: 200, waiting: 1, oldestWaitMs: 150, waiterMs: 150, reviewed: true } },
      { kind: 'schedule_blocked', reason: 'Missing owner' },
      { kind: 'schedule_paused' },
      { kind: 'schedule_review' },
    ]
    const wait = vi.spyOn(ctx.agentTeams, 'wait')
    const strategy = { action: 'Inspect affected tasks', tools: ['team_graph'] }
    const current = { status: 'running', revision: 4 } as const
    const deliver = async (result: TeamScheduleWaitResult) => {
      wait.mockResolvedValueOnce(result)
      const output = await execute(ctx, lead, 'team_schedule_wait', {})
      expect(JSON.parse(text(output))).toEqual(result)
    }
    for (const [index, signal] of signals.entries()) {
      await deliver({ ...current, inputPending: false, event: { ...signal, sequence: index + 1 }, strategy })
    }
    await deliver({ ...current, inputPending: true })
    const schema = ctx.tools.get('team_schedule_wait', scopeOf(lead.ctx))!.output.schema
    const event = { kind: 'task_failed', sequence: 1, taskId }
    for (const invalid of [
      { inputPending: false },
      { inputPending: true, event, strategy },
      { inputPending: false, event },
      { inputPending: false, strategy },
      { inputPending: false, event: { kind: 'task_failed', sequence: 1 }, strategy },
    ]) expect(validateJsonSchemaValue(schema, { ...current, ...invalid })).not.toEqual([])
  })

  it.each([100, 256])('continues until workers complete all %i tasks', async (size) => {
    const script = Array.from({ length: size * 5 }, () => (request: GenerateOptions) => {
      if (request.sessionId === lead.id) return textResponse('Reviewing worker results')
      const task = ctx.agentTeams.listTasks(lead).find(item => item.ownerId === request.sessionId &&
        (item.status === 'dispatching' || item.status === 'in_progress'))
      if (task && request.messages.at(-1)?.role !== 'tool') {
        return toolCallResponse('get-' + task.id, 'team_task_get', { task_id: task.id })
      }
      if (!task) return textResponse('Work finished')
      return toolCallResponse('complete-' + task.id, 'team_task_update', {
        task_id: task.id, action: 'complete', expected_revision: task.revision,
      })
    })
    const { ctx, lead } = await setup(script)
    const board = ctx.agentTeams
    let peak = 0
    const off = ctx.on('subagent/start', () => {
      peak = Math.max(peak, ctx.subagents.capacityOf(lead).running)
    }, { global: true })
    try {
      for (let index = 0; index < size; index++) {
        await board.createTask(lead, {
          subject: 'Work ' + String(index), description: 'Complete independent work',
          reads: [{ kind: 'path', type: 'file', path: 'shared' }],
          writes: [{ kind: 'path', type: 'file', path: 'output-' + String(index % 16) }],
        })
      }
      expect((await execute(ctx, lead, 'team_schedule_start', {})).isError).toBe(false)
      const wait = async () => {
        const result = await execute(ctx, lead, 'team_schedule_wait', {})
        expect(result.isError, text(result)).toBe(false)
        return JSON.parse(text(result)) as TeamScheduleWaitResult
      }
      let decision = await wait()
      while (decision.event?.kind === 'write_hotspot') {
        const sequence = decision.event.sequence
        decision = await wait()
        expect(decision.event?.sequence).toBeGreaterThan(sequence)
      }
      expect(decision.event?.kind).toBe('schedule_review')
      expect(peak).toBeGreaterThan(1)
      expect(peak).toBeLessThanOrEqual(ctx.subagents.maxActiveSubagents)
      expect(board.listTasks(lead).every(task => task.status === 'completed')).toBe(true)
      const finish = await execute(ctx, lead, 'team_schedule_finish', { revision: decision.revision })
      expect(JSON.parse(text(finish))).toMatchObject({ status: 'finished' })
    } finally {
      off()
    }
  }, 45_000)
})
