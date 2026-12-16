/** Task-board tools and guidance added for Agents whose subagent tree runs in Team mode. */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SubagentError } from '@deepseek-ai/dsh-subagent'
import type { TeamTaskId, TeamTaskView } from '@deepseek-ai/dsh-agent-team'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import type { InferValue, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { brandString } from '@deepseek-ai/dsh-brand'

/** Cordis plugin name. */
export const name = 'tool-agent-team'
/** Services required by the Team tool plugin. */
export const inject = ['agentTeams', 'subagents', 'tools', 'systemPrompt', 'agents']

/** The Team tool plugin takes no configuration. */
export type Config = Record<never, never>

/** Loader schema for the opt-in Team tool plugin. */
export const Config: z<Config> = z.object({})

/** Configuration keys removed when Team reused subagent creation and messaging. */
const REMOVED_CONFIG_KEYS = ['interrupt', 'freshProvider', 'forkProvider'] as const

/** Model-facing collaboration guidance shared by Lead and teammates. */
const TEAM_POLICY = `Agent Teams is available in this session.

Every member may create tasks, including while work is running. Check the board for duplicates. Declare reads and writes as workspace-relative files or directories, using [] for none. Keep writes narrow. Use blocked_by only for actual prerequisites. A parent_task_id records where the work came from and does not block execution. Reads can run together. Overlapping writes exclude other access. Before accessing new resources, edit your declarations and wait for success. On conflict use send_message to coordinate with holders. Stop safely and release before waiting in a cycle, then inform the Lead.

Lead: set a short plan with measurable milestones. Publish independent work across stages together with team_task_create. Set phase to a matching milestone, and only use blocked_by for true prerequisites. Start once with team_schedule_start, goal and plan. The scheduler fills slots automatically. While work proceeds, call team_schedule_wait alone. Do not poll workers or the board. On a milestone, failure, escalation, hotspot or user input, inspect affected tasks and advance or revise the plan. Use team_schedule_resume with a revised plan when needed. Keep unrelated work moving. Delegate any newly independent implementation, investigation, tests and reviews. Retire obsolete work safely with its owners. Let ordinary queues drain. For reported hotspots, choose a response that fits the work, such as narrower scopes, an integration owner, or preserving necessary serialization. Verify outputs at review and call team_schedule_finish with the reviewed revision. New work invalidates review.

Workers: read your assignment with team_task_get. Publish independent discoveries early with team_task_create and parent_task_id, even at the delegation depth limit. Continue your own part. Release unused grants promptly. Coordinate handoffs with send_message. Do not hold resources while waiting for work that needs them. Use team_task_update to record output and complete with the latest revision. Before adding unmet prerequisites with set_dependencies, stop safely and save a handoff in output. This releases the assignment for redispatch, so stop working on it. For denied access changes, negotiate with holders first. If unresolved, use escalate with a description of what you tried. The board records routine progress. Message the Lead only when a decision is needed.`

const RESOURCE = {
  type: 'object', additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, enum: ['path'] },
    type: { type: 'string', required: true, enum: ['file', 'directory'] },
    path: { type: 'string', required: true },
  },
} as const
const DECLARATIONS = { type: 'array', items: RESOURCE } as const
const IDS = { type: 'array', required: true, items: { type: 'string' } } as const
const RESOURCE_VIEW = {
  type: 'object', additionalProperties: false,
  properties: {
    id: { type: 'string', required: true }, resource: { ...RESOURCE, required: true },
    readers: IDS, writers: IDS, waitingReaders: IDS, waitingWriters: IDS,
  },
} as const

/** One shared task, matching the public `TeamTaskView`. */
const TASK_VIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    revision: { type: 'integer', required: true },
    subject: { type: 'string', required: true },
    description: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: ['pending', 'dispatching', 'failed', 'in_progress', 'completed', 'deleted'] },
    owner: { type: 'string' },
    blockedBy: { type: 'array', required: true, items: { type: 'string' } },
    output: { type: 'string' }, phase: { type: 'string' },
    creatorName: { type: 'string' }, parentTaskId: { type: 'string' },
    reads: DECLARATIONS, writes: DECLARATIONS,
    conflicts: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      resource: { type: 'string', required: true }, taskId: { type: 'string', required: true },
      owner: { type: 'string', required: true }, access: { type: 'string', required: true },
    } } },
    writeScopes: { type: 'array', required: true, items: { type: 'string' } },
    ready: { type: 'boolean', required: true },
    writeScopeWarnings: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

const TASK_LIST_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tasks: { type: 'array', required: true, items: TASK_VIEW_SCHEMA },
    nextCursor: { type: 'integer' },
  },
} as const

/**
 * Declare one canonical output schema with compact model-facing JSON. Every
 * Team result is a fixed record, so the declared schema is what makes the
 * compiler check `execute` against the value the model is promised.
 * @param schema - canonical value schema for one tool.
 * @returns the `output` declaration accepted by {@link defineTool}.
 */
function jsonOutput<const S extends ValueSchemaSpec>(schema: S): {
  schema: S
  render: (args: unknown, value: InferValue<S>) => [{ type: 'text'; text: string }]
} {
  return {
    schema,
    render: (_args: unknown, value: InferValue<S>) => [{ type: 'text', text: JSON.stringify(value) }],
  }
}

/** One task as the model sees it: the owner's Session id is replaced by its agent name. */
type NamedTaskView = Omit<TeamTaskView, 'ownerId' | 'ownerName'> & { readonly owner?: string }

/** Names of the Team tools added for Agents in Team mode. */
const CONTROLS = ['start', 'pause', 'resume', 'finish'] as const
const TEAM_TOOL_NAMES: readonly string[] = ['team_resource_list', 'team_resource_get', 'team_schedule_status', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']

/** Recover the caller of a Team tool; only an Agent-less direct batch lacks one. */
function callingAgent(agent: Agent | undefined, toolName: string): Agent {
  if (agent === undefined) throw new ToolContextUnavailableError(`${toolName} requires a calling Agent`)
  return agent
}

/**
 * Register Team tools and guidance selected by each caller's root Session mode. The tools are
 * added for a root and its live descendants when the root Session's mode turns on, for a child
 * when it joins an enabled tree, and on creation or resume; they are removed when the mode turns
 * off or a child loses its live root. A failure to read the mode, other than a child without a
 * live root, fails the Agent's creation.
 * @param ctx - context carrying Team, subagent, tool, and system prompt services.
 * @param config - the empty plugin configuration; removed keys fail at load.
 */
export function apply(ctx: Context, config: Config = {}): void {
  for (const key of REMOVED_CONFIG_KEYS) {
    if (Object.hasOwn(config, key)) {
      throw new Error(`tool-agent-team: ${key} is no longer supported; create teammates with a subagent tool`)
    }
  }
  const withOwnerName = ({ ownerId, ownerName, createdBy: _creator, ...task }: TeamTaskView): NamedTaskView =>
    ownerId === undefined ? task : { ...task, owner: ownerName ?? ownerId }
  const enabled = (agent: Agent | undefined): boolean => {
    if (agent === undefined) return false
    try {
      return ctx.agentTeams.isEnabled(agent)
    } catch (error: unknown) {
      if (!(error instanceof SubagentError) || error.code !== 'UNAUTHORIZED') throw error
      // An independently resumed child has no active root to supply Team mode.
      return false
    }
  }
  const tools = new AgentToolRegistry()
  const sync = (agent: Agent): void => { tools.set(agent, enabled(agent)
    ? ctx.subagents.rootOf(agent) === agent ? [...TEAM_TOOL_NAMES, 'team_schedule_wait', ...CONTROLS.map(op => 'team_schedule_' + op)] : TEAM_TOOL_NAMES
    : []) }
  const syncAll = (): void => { for (const agent of ctx.agents.list()) sync(agent) }
  ctx.on('agent/created', ({ agent }) => { sync(agent) })
  ctx.on('subagent/start', ({ id }) => {
    const child = ctx.agents.get(id)
    if (child !== undefined) sync(child)
  })
  // A root mode change reaches every descendant; a disposed root leaves its children without Team mode.
  ctx.on('session/event', (_session, event) => { if (event.type === 'team/mode') syncAll() }, { global: true })
  ctx.on('agent/disposed', syncAll)
  ctx.systemPrompt.section({
    name: 'team:policy',
    retirement: 'The shared task board is no longer available. Its instructions no longer apply.',
    order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY'),
    text: ({ agent }) => enabled(agent) ? TEAM_POLICY : '',
  })
  ctx.effect(() => tools.register(defineTool({
    name: 'team_task_create',
    host: 'independent',
    description: 'Create one unowned pending task on the shared Team task board.',
    parameters: {
      subject: { type: 'string', required: true, description: 'Concise task title.' },
      description: { type: 'string', required: true, description: 'Complete task details and acceptance criteria.' },
      phase: { type: 'string', description: 'Optional plan milestone. Does not block dispatch.' },
      blocked_by: { type: 'array', items: { type: 'string' }, description: 'Task ids that must complete first.' },
      reads: { ...DECLARATIONS, required: true },
      writes: { ...DECLARATIONS, required: true },
      parent_task_id: { type: 'string', description: 'Optional source task. Does not imply execution order.' },
    },
    output: jsonOutput(TASK_VIEW_SCHEMA),
    async execute(args, exec) {
      const caller = callingAgent(exec.agent, 'team_task_create')
      const task = await ctx.agentTeams.createTask(caller, {
        subject: args.subject,
        description: args.description,
        ...(args.phase !== undefined && { phase: args.phase }),
        ...args.blocked_by === undefined ? {} : { blockedBy: args.blocked_by.map(brandString<TeamTaskId>) },
        reads: args.reads, writes: args.writes,
        ...(args.parent_task_id !== undefined && { parentTaskId: brandString<TeamTaskId>(args.parent_task_id) }),
      }, exec.signal)
      return withOwnerName(task)
    },
  })), 'tool-agent-team.team_task_create')

  ctx.effect(() => tools.register(defineTool({
    name: 'team_task_list',
    host: 'independent',
    description: 'List shared tasks, including readiness, owner, revision, blockers, and write-scope warnings.',
    parameters: {
      status: {
        type: 'string',
        enum: ['pending', 'dispatching', 'failed', 'in_progress', 'completed'],
        description: 'Optional exact status filter.',
      },
      owner: { type: 'string', description: 'Optional owner agent name filter; cannot be combined with unowned.' },
      unowned: { type: 'boolean', description: 'Filter tasks by whether they have no owner; cannot be combined with owner.' },
      ready: { type: 'boolean', description: 'Optional readiness filter.' },
      cursor: { type: 'integer', description: 'Zero-based result offset. Defaults to 0.' },
      limit: { type: 'integer', description: 'Number of rows, 1 through 100. Defaults to 50.' },
    },
    output: jsonOutput(TASK_LIST_VALUE_SCHEMA),
    // Board reads project the Team Lead journal without appending to it.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const cursor = args.cursor ?? 0
      const limit = args.limit ?? 50
      if (!Number.isSafeInteger(cursor) || cursor < 0) throw new ToolArgsError(['cursor must be a non-negative safe integer'])
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new ToolArgsError(['limit must be an integer from 1 through 100'])
      const caller = callingAgent(exec.agent, 'team_task_list')
      if (args.owner !== undefined && args.unowned !== undefined) throw new ToolArgsError(['owner and unowned filters cannot be combined'])
      const owner = args.owner === undefined
        ? undefined
        : await ctx.subagents.resolveName(caller, args.owner, exec.signal)
      const filtered = ctx.agentTeams.listTasks(caller).filter(task =>
        (args.status === undefined || task.status === args.status)
        && (owner === undefined || task.ownerId === owner)
        && (args.unowned === undefined || (task.ownerId === undefined) === args.unowned)
        && (args.ready === undefined || task.ready === args.ready))
      const page = filtered.slice(cursor, cursor + limit)
      return {
        tasks: page.map(withOwnerName),
        ...(cursor + limit < filtered.length ? { nextCursor: cursor + limit } : {}),
      }
    },
  })), 'tool-agent-team.team_task_list')

  ctx.effect(() => tools.register(defineTool({
    name: 'team_task_get',
    host: 'independent',
    description: 'Read the complete latest value of one shared task before changing or executing it.',
    parameters: {
      task_id: { type: 'string', required: true, description: 'Shared task id.' },
    },
    output: jsonOutput(TASK_VIEW_SCHEMA),
    // A concurrent acknowledgement only advances an existing reservation owned by this caller.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const caller = callingAgent(exec.agent, 'team_task_get')
      const task = await ctx.agentTeams.readAssignment(caller, brandString<TeamTaskId>(args.task_id))
      return withOwnerName(task)
    },
  })), 'tool-agent-team.team_task_get')

  ctx.effect(() => tools.register(defineTool({
    name: 'team_task_update',
    host: 'independent',
    description: 'Compare-and-set a shared task action using the latest revision from team_task_get or team_task_list.',
    parameters: {
      task_id: { type: 'string', required: true, description: 'Shared task id.' },
      expected_revision: { type: 'integer', required: true, description: 'Current task revision used as the CAS precondition.' },
      action: {
        type: 'string',
        required: true,
        enum: ['claim', 'release', 'edit', 'set_dependencies', 'escalate', 'complete', 'reopen', 'reassign', 'delete'],
        description: 'Task transition to apply.',
      },
      subject: { type: 'string', description: 'Replacement title for edit.' },
      description: { type: 'string', description: 'Replacement details for edit or required reason for escalate.' },
      output: { type: 'string', description: 'Result or handoff for edit, set_dependencies or complete.' },
      phase: { type: 'string', description: 'Optional plan milestone. Does not block dispatch.' },
      blocked_by: { type: 'array', items: { type: 'string' }, description: 'Complete blocker list for set_dependencies.' },
      reads: DECLARATIONS, writes: DECLARATIONS,
      owner: { type: 'string', description: 'Agent name of the root or any continuable descendant for root-only reassign; omit to unassign.' },
    },
    output: jsonOutput(TASK_VIEW_SCHEMA),
    async execute(args, exec) {
      const caller = callingAgent(exec.agent, 'team_task_update')
      const taskId = brandString<TeamTaskId>(args.task_id)
      const task = await ctx.agentTeams.updateTask(caller, {
        taskId,
        expectedRevision: args.expected_revision,
        action: args.action,
        ...(args.output !== undefined && { output: args.output }),
        ...args.subject === undefined ? {} : { subject: args.subject },
        ...args.description === undefined ? {} : { description: args.description },
        ...(args.phase !== undefined && { phase: args.phase }),
        ...args.blocked_by === undefined ? {} : { blockedBy: args.blocked_by.map(brandString<TeamTaskId>) },
        ...(args.reads && { reads: args.reads }), ...(args.writes && { writes: args.writes }),
        ...args.owner === undefined ? {} : { owner: await ctx.subagents.resolveName(caller, args.owner, exec.signal) },
      }, exec.signal)
      return withOwnerName(task)
    },
  })), 'tool-agent-team.team_task_update')
  ctx.effect(() => tools.register(defineTool({
    name: 'team_schedule_wait', host: 'independent',
    description: 'Lead only. Wait for a decision event or incoming message without polling. Call alone while dispatch runs.',
    parameters: {},
    output: jsonOutput({ type: 'object', additionalProperties: false, properties: {
      status: { type: 'string', required: true }, revision: { type: 'integer', required: true },
      inputPending: { type: 'boolean', required: true },
    } }),
    async execute(_args, exec) {
      return ctx.agentTeams.wait(callingAgent(exec.agent, 'team_schedule_wait'), exec.signal)
    },
  })), 'tool-agent-team.team_schedule_wait')
  for (const operation of [...CONTROLS, 'status'] as const) {
    const name = 'team_schedule_' + operation
    ctx.effect(() => tools.register(defineTool({
      name, host: 'independent',
      description: operation === 'status' ? 'Inspect automatic dispatch and current tree capacity.'
        : 'Lead only: ' + operation + ' automatic dispatch. Finish requires the reviewed revision.',
      parameters: {
        revision: { type: 'integer', description: 'Reviewed schedule revision for finish.' },
        ...((operation === 'start' || operation === 'resume') && {
          plan: { type: 'array' as const, items: { type: 'string' as const }, description: 'Ordered milestones and acceptance criteria.' },
        }),
        ...(operation === 'start' && { goal: { type: 'string' as const, description: 'Overall goal and acceptance criteria.' } }),
      },
      output: jsonOutput({ type: 'object', additionalProperties: false, properties: {
        plan: { type: 'array', items: { type: 'string' } }, goal: { type: 'string' },
        available: { type: 'integer', required: true }, ready: { type: 'integer', required: true },
        resourceBlocked: { type: 'integer', required: true }, dependencyBlocked: { type: 'integer', required: true },
        writeHotspotThreshold: { type: 'integer', required: true },
        hotspots: { type: 'array', required: true, items: { type: 'object', additionalProperties: false,
          properties: { resource: { type: 'string', required: true }, writers: IDS } } },
        status: { type: 'string', required: true }, revision: { type: 'integer', required: true },
        running: { type: 'integer', required: true }, limit: { type: 'integer', required: true }, reason: { type: 'string' },
      } }),
      isConcurrencySafe: () => operation === 'status',
      async execute(args, exec) {
        return ctx.agentTeams.schedule(callingAgent(exec.agent, name), operation, args.revision, args.goal, args.plan)
      },
    })), 'tool-agent-team.' + name)
  }
  ctx.effect(() => tools.register(defineTool({
    name: 'team_resource_list', host: 'independent', description: 'List shared resources, current holders and pending tasks.',
    parameters: { cursor: { type: 'integer' }, limit: { type: 'integer' } },
    output: jsonOutput({ type: 'object', additionalProperties: false, properties: {
      resources: { type: 'array', required: true, items: RESOURCE_VIEW }, nextCursor: { type: 'integer' },
    } }),
    isConcurrencySafe: () => true,
    async execute({ cursor = 0, limit = 50 }, exec) {
      if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new ToolArgsError(['Use a nonnegative cursor and a limit from 1 to 100'])
      }
      const rows = ctx.agentTeams.listResources(callingAgent(exec.agent, 'team_resource_list'))
      return { resources: rows.slice(cursor, cursor + limit), ...(cursor + limit < rows.length && { nextCursor: cursor + limit }) }
    },
  })), 'tool-agent-team.team_resource_list')
  ctx.effect(() => tools.register(defineTool({
    name: 'team_resource_get', host: 'independent', description: 'Inspect a resource by its shared board id.',
    parameters: { id: { type: 'string', required: true } },
    output: jsonOutput(RESOURCE_VIEW),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const row = ctx.agentTeams.listResources(callingAgent(exec.agent, 'team_resource_get')).find(r => r.id === args.id)
      if (!row) throw new ToolArgsError(['Unknown resource id. Check team_resource_list.'])
      return row
    },
  })), 'tool-agent-team.team_resource_get')
  // Including after registration lets a name conflict fail this plugin at load.
  ctx.tools.include(tools)
  // Agents created before this plugin loaded receive no creation event.
  syncAll()
}
