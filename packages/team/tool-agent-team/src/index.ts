/** Task-board tools and guidance added for Agents whose subagent tree runs in Team mode. */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SubagentError } from '@deepseek-ai/dsh-subagent'
import type { TeamLeadEvent, TeamResourceRead, TeamTaskId, TeamTaskView } from '@deepseek-ai/dsh-agent-team'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import type { InferValue, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { brandString } from '@deepseek-ai/dsh-brand'
import { registerFileProducts } from './file-products.ts'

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
const TEAM_POLICY = `Agent Teams is available in this session. Default to parallel execution. Many agents can work in this workspace at once. Honor the user's scope, limits and requests for extra caution.

Use declared resources immediately. Before you or a program you run reads or writes any other workspace path, request it with team_task_update (action edit, task_id, expected_revision). Include search roots, script inputs and generated files. Send each changed reads or writes list in full, keeping paths still in use. Omit unchanged lists. Wait for the edit to succeed before using new paths. Use the returned revision for your next update.

Anyone can publish work immediately with team_task_create. Split by deliverable. Issue one call per distinct task in the same response. Keep briefs short. Include acceptance criteria and applicable user constraints on tools, scope and paths. Do not wait for approval, free slots or another task to finish before publishing in-scope work. Publish known producers before consumers, including work across milestones.

Declare narrow workspace-relative files or directories in reads and writes, including script outputs. Use [] for none. Readers share access. The scheduler orders producers before consumers and serializes overlapping writes. For a specific input, set producer to its task id or version to its exact number. Check team_resource_get for the latest version and writer. If the input was replaced, replan before reading it. Reserve blocked_by for other prerequisites.

As Lead, when outputs and paths are clear, publish tasks in your first response. Leave input inspection to the owners. Otherwise run discovery alongside known work. Start once with team_schedule_start and a concise goal. Add plan milestones only for useful decisions. When dispatch is active and you have no action to take, call team_schedule_wait alone. Do not poll workers or the board. If inputPending is true, address incoming messages. Otherwise use event.kind, strategy.action and strategy.tools to handle the current event. At each decision, publish newly independent work.

For a major plan change, pause dispatch with team_schedule_pause if affected tasks could start. Keep running owners in control of their access. Use team_task_update to redirect explicit dependencies and delete obsolete pending tasks. Publish replacements. Preview pending read/write changes together with team_graph_plan, then apply with current revisions and resume with team_schedule_resume and the revised plan. Only call team_schedule_finish after receiving schedule_review and verifying outputs.

Workers use the matching Team grant directly. If missing or stale, get the current assignment with team_task_get. Batch independent reads. Publish independent discoveries early with team_task_create and parent_task_id, even at the delegation depth limit. Continue your own work. Drop reads after last use. Publish stable outputs before releasing writes. A contested edit waits for access by default. To negotiate instead, set wait_for_resources to false and use send_message before escalating. Stop work on requeued tasks. Complete on the board with output and the latest revision. Message the Lead only for decisions.`

const RESOURCE = {
  type: 'object', additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, enum: ['path'] },
    type: { type: 'string', required: true, enum: ['file', 'directory'] },
    path: { type: 'string', required: true },
  },
} as const
const DECLARATIONS = { type: 'array', items: RESOURCE } as const
const READS = {
  type: 'array', items: { ...RESOURCE, properties: {
    ...RESOURCE.properties,
    version: { oneOf: [{ type: 'string', const: 'current' }, { type: 'integer' }],
      description: 'Exact resource version (0 for the initial state), or current to read before pending writes. Omit for planned output.' },
    producer: { type: 'string', description: 'Task id whose output to read before another task replaces it. Omit version when set.' },
  } },
} as const
const IDS = { type: 'array', required: true, items: { type: 'string' } } as const
const STATUS = { type: 'string', required: true, enum: ['pending', 'dispatching', 'failed', 'in_progress', 'completed', 'deleted'] } as const
const COUNT = { type: 'integer', required: true } as const
const TEXT = { type: 'string', required: true } as const
const CONFLICTS = {
  type: 'array', items: { type: 'object', additionalProperties: false, properties: {
    resource: TEXT, taskId: TEXT, owner: TEXT, access: { ...TEXT, enum: ['read', 'write'] },
  } },
} as const
const GRAPH_HOLD = {
  type: 'object', additionalProperties: false, properties: {
    resource: TEXT, heldMs: COUNT, oldestWaitMs: COUNT,
    waiterMs: COUNT, waiting: COUNT, reviewed: { type: 'boolean', required: true },
  },
} as const
const GRAPH_ACCESS = { type: 'string', enum: ['read', 'current', 'write'] } as const
const GRAPH_SUMMARY = {
  type: 'object', required: true, additionalProperties: false, properties: {
    pending: COUNT, running: COUNT, ready: COUNT, resourceBlocked: COUNT,
    dependencyBlocked: COUNT, cycles: COUNT, hotspots: COUNT,
  },
} as const
const RESOURCE_VIEW = {
  type: 'object', additionalProperties: false,
  properties: {
    id: { type: 'string', required: true }, resource: { ...RESOURCE, required: true },
    readers: IDS, writers: IDS, waitingReaders: IDS, waitingWriters: IDS,
    version: COUNT, lastWriterTaskId: { type: 'string' }, previousWriterTaskId: { type: 'string' }, deleted: { type: 'boolean' },
  },
} as const

function inputReads(items: InferValue<typeof READS>): TeamResourceRead[] {
  return items.map(({ producer, ...read }) => ({
    ...read, ...(producer !== undefined && { producer: brandString<TeamTaskId>(producer) }),
  }))
}

const ACCESS_STATUS = {
  suspended: { type: 'boolean' },
  versionIssues: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
    resource: TEXT, version: COUNT, lastWriterTaskId: { type: 'string' },
    reason: { type: 'string', required: true, enum: ['superseded', 'missing', 'deleted'] },
  } } },
} as const

function leadEvent<const K extends TeamLeadEvent['kind'], const P extends ParameterSchemaSpec>(kind: K, fields: P) {
  return {
    type: 'object', additionalProperties: false,
    properties: { kind: { ...TEXT, const: kind }, sequence: COUNT, ...fields },
  } as const
}

const LEAD_EVENT = {
  required: true, oneOf: [
    leadEvent('milestone_completed', { milestone: TEXT }),
    leadEvent('resource_cycle', { taskIds: IDS }),
    leadEvent('write_hotspot', { resource: TEXT, writers: IDS }),
    leadEvent('task_failed', { taskId: TEXT }),
    leadEvent('resource_hold_review', {
      taskId: TEXT, hold: { ...GRAPH_HOLD, required: true }, availableSlots: COUNT, unlocks: COUNT, minMs: COUNT, budgetMs: COUNT,
    }),
    leadEvent('worker_escalation', { taskId: TEXT, reason: TEXT, conflicts: { ...CONFLICTS, required: true } }),
    leadEvent('schedule_blocked', { reason: TEXT }),
    leadEvent('schedule_review', {}),
    leadEvent('schedule_paused', { reason: { type: 'string' } }),
  ],
} as const

const WAIT_FIELDS = { status: TEXT, revision: COUNT } as const
const WAIT_RESULT = {
  oneOf: [
    { type: 'object', additionalProperties: false, properties: {
      ...WAIT_FIELDS, inputPending: { type: 'boolean', required: true, const: false }, event: LEAD_EVENT,
      strategy: { type: 'object', required: true, additionalProperties: false, properties: { action: TEXT, tools: IDS } },
    } },
    { type: 'object', additionalProperties: false, properties: {
      ...WAIT_FIELDS, inputPending: { type: 'boolean', required: true, const: true },
    } },
  ],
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
    status: STATUS,
    owner: { type: 'string' },
    blockedBy: { type: 'array', required: true, items: { type: 'string' } },
    resourceBlockedBy: { type: 'array', items: { type: 'string' } },
    output: { type: 'string' }, phase: { type: 'string' },
    creatorName: { type: 'string' }, parentTaskId: { type: 'string' },
    reads: READS, writes: DECLARATIONS,
    ...ACCESS_STATUS,
    requestedAccess: { type: 'object', additionalProperties: false, properties: {
      reads: { ...READS, required: true }, writes: { ...DECLARATIONS, required: true },
    } },
    products: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      resource: { ...RESOURCE, required: true }, version: COUNT, deleted: { type: 'boolean' },
    } } },
    conflicts: CONFLICTS,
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
const TEAM_TOOL_NAMES: readonly string[] = [
  'team_graph', 'team_graph_plan', 'team_resource_list', 'team_resource_get', 'team_schedule_status',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
]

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
  registerFileProducts(ctx, enabled)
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
  ctx.systemPrompt.context({
    name: 'team:grant',
    order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
    interpolate: false,
    text: ({ agent }) => {
      if (!agent || !enabled(agent)) return ''
      const grant = ctx.agentTeams.initialGrant(agent)
      if (!grant) return ''
      const { taskId, revision, reads, writes } = grant
      return 'Team grant ' + JSON.stringify({ task_id: taskId, expected_revision: revision, reads, writes })
    },
  })
  // Direct delegations notify their caller. Scheduled workers publish results to the board.
  const delegationOrder = ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT')
  const workflowOrder = ctx.systemPrompt.getSectionOrder('TOOL_WORKFLOW')
  ctx.on('system-prompt/assemble', (assembly, _context, next) => {
    if (assembly.sections.some(section => section.name === 'team:policy' && section.text === TEAM_POLICY && !section.retire)) {
      for (const section of assembly.sections) {
        if (section.complete || section.retire || !section.text) continue
        if (section.name === 'tool:subagent' && section.order === delegationOrder) {
          section.text = `The scheduler can run up to ${ctx.subagents.maxActiveSubagents} subagents concurrently across this tree. ` +
            'Use team_task_create for Team work. The limit applies to active workers, not published tasks. ' +
            'Declare files changed by shell commands, formatters and generators. Review the final diff and run relevant tests.'
        } else if (section.order === workflowOrder && section.name.startsWith('tool:')) {
          section.text = `Use the ${section.name.slice(5)} tool for explicitly requested scripted workflows. Use Team tasks for ordinary parallel work.`
        }
      }
    }
    return next()
  })
  ctx.effect(() => tools.register(defineTool({
    name: 'team_graph', host: 'independent',
    description: 'Inspect tasks and edges from prerequisite to dependent. Shared cycle labels flag deadlocks. Each hold highlights one resource. waiterMs sums current wait durations. reviewed means the scheduler queued a review.',
    parameters: {
      task_id: { type: 'string', description: 'Focus on this task. Omit when filtering by resource.' },
      resource: { ...RESOURCE, description: 'Focus on overlapping scopes.' },
      cursor: { type: 'integer', description: 'Resume at nextCursor.' },
      limit: { type: 'integer', description: '1 to 100 rows per list. Defaults to 50.' },
    },
    output: jsonOutput({ type: 'object', additionalProperties: false, properties: {
      summary: GRAPH_SUMMARY,
      tasks: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
        id: { type: 'string', required: true }, revision: COUNT, status: STATUS, owner: { type: 'string' },
        ready: { type: 'boolean', required: true }, blockers: COUNT, dependents: COUNT, unlocks: COUNT,
        cycle: { type: 'string' }, access: GRAPH_ACCESS, request: GRAPH_ACCESS,
        hold: GRAPH_HOLD, ...ACCESS_STATUS,
      } } },
      edges: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
        from: { type: 'string', required: true }, to: { type: 'string', required: true },
        reason: { type: 'string', required: true, enum: ['produce', 'current', 'serialize', 'hold', 'request', 'explicit'] },
        resource: { type: 'string' }, fromAccess: { type: 'string', enum: ['read', 'write'] },
        toAccess: { type: 'string', enum: ['read', 'write'] },
      } } },
      nextCursor: { type: 'integer' },
    } }),
    isConcurrencySafe: () => true,
    execute({ task_id, resource, cursor, limit }, exec) {
      return Promise.resolve(ctx.agentTeams.graph(callingAgent(exec.agent, 'team_graph'), {
        ...(task_id !== undefined && { taskId: brandString<TeamTaskId>(task_id) }),
        ...(resource !== undefined && { resource }),
        ...(cursor !== undefined && { cursor }),
        ...(limit !== undefined && { limit }),
      }))
    },
  })), 'tool-agent-team.team_graph')
  ctx.effect(() => tools.register(defineTool({
    name: 'team_graph_plan', host: 'independent',
    description: 'Preview a graph rewrite. Compare readiness and cycles. Only the Lead can apply a batch of pending changes. Workers in retryableEdits lose their last blocker, those in reblockedEdits regain one. Previews grant no access. Retry edits after release.',
    parameters: {
      changes: { type: 'array', required: true, description: 'Replace supplied fields. Omit unchanged fields.', items: {
        type: 'object', additionalProperties: false, properties: {
          task_id: { type: 'string', required: true }, expected_revision: COUNT,
          reads: READS, writes: DECLARATIONS, description: { type: 'string' },
          keep_running: { type: 'boolean', description: 'Preview an in-progress owner narrowing access and continuing. Omit to simulate yielding. Incompatible with apply=true.' },
        },
      } },
      apply: { type: 'boolean', description: 'Defaults to preview. Only the Lead may apply changes to pending tasks.' },
    },
    output: jsonOutput({ type: 'object', additionalProperties: false, properties: {
      applied: { type: 'boolean', required: true }, before: GRAPH_SUMMARY, after: GRAPH_SUMMARY,
      gainedReady: IDS, lostReady: IDS, retryableEdits: IDS, reblockedEdits: IDS, cyclicTasks: IDS,
    } }),
    isConcurrencySafe: args => !args.apply,
    async execute({ changes, apply }, exec) {
      return ctx.agentTeams.planGraph(callingAgent(exec.agent, 'team_graph_plan'), {
        changes: changes.map(({ task_id, expected_revision, keep_running, reads, ...fields }) => ({
          taskId: brandString<TeamTaskId>(task_id), expectedRevision: expected_revision, ...fields,
          ...(reads && { reads: inputReads(reads) }),
          ...(keep_running !== undefined && { keepRunning: keep_running }),
        })),
        ...(apply !== undefined && { apply }),
      }, exec.signal)
    },
  })), 'tool-agent-team.team_graph_plan')
  ctx.effect(() => tools.register(defineTool({
    name: 'team_task_create',
    host: 'independent',
    description: 'Publish a pending task immediately. Call once per independent deliverable, even when all worker slots are busy.',
    parameters: {
      subject: { type: 'string', required: true, description: 'Concise task title.' },
      description: { type: 'string', required: true, description: 'Deliverable, acceptance criteria and applicable user constraints.' },
      phase: { type: 'string', description: 'Optional plan milestone. Does not block dispatch.' },
      blocked_by: { type: 'array', items: { type: 'string' }, description: 'Task ids that must complete first.' },
      reads: { ...READS, required: true },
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
        reads: inputReads(args.reads), writes: args.writes,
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
    description: 'Edit using the latest task revision. Replace changed lists, omit unchanged ones and use [] to clear. Workers control active grants. The Lead can release a suspended assignment to resolve a cycle. Redirect explicit dependents before deleting work.',
    parameters: {
      task_id: { type: 'string', required: true, description: 'Shared task id.' },
      expected_revision: { type: 'integer', required: true, description: 'Current task revision used as the CAS precondition.' },
      action: {
        type: 'string',
        required: true,
        enum: ['claim', 'release', 'edit', 'yield', 'set_dependencies', 'escalate', 'complete', 'reopen', 'reassign', 'delete'],
        description: 'Yield after stopping safely to requeue with revised scopes. Adding unmet prerequisites also requeues active work.',
      },
      subject: { type: 'string', description: 'Replacement title for edit.' },
      description: { type: 'string', description: 'Replacement details for edit or required reason for escalate.' },
      output: { type: 'string', description: 'Result or handoff for edit, yield, set_dependencies or complete.' },
      phase: { type: 'string', description: 'Optional plan milestone. Does not block dispatch.' },
      blocked_by: { type: 'array', items: { type: 'string' }, description: 'Complete blocker list for set_dependencies.' },
      reads: READS, writes: DECLARATIONS,
      wait_for_resources: { type: 'boolean', description: 'Worker edit waits for access by default. Set false to receive conflicts immediately for negotiation.' },
      owner: { type: 'string', description: 'Agent name of the root or any continuable descendant for root-only reassign; omit to unassign.' },
    },
    output: jsonOutput(TASK_VIEW_SCHEMA),
    async execute(args, exec) {
      const caller = callingAgent(exec.agent, 'team_task_update')
      const taskId = brandString<TeamTaskId>(args.task_id)
      const wait = args.action === 'edit' && ctx.subagents.rootOf(caller) !== caller
      if (args.wait_for_resources !== undefined && !wait) throw new ToolArgsError(['Only a worker edit accepts wait_for_resources.'])
      const task = await ctx.agentTeams.updateTask(caller, {
        ...(wait && { waitForResources: args.wait_for_resources ?? true }),
        taskId,
        expectedRevision: args.expected_revision,
        action: args.action,
        ...(args.output !== undefined && { output: args.output }),
        ...args.subject === undefined ? {} : { subject: args.subject },
        ...args.description === undefined ? {} : { description: args.description },
        ...(args.phase !== undefined && { phase: args.phase }),
        ...args.blocked_by === undefined ? {} : { blockedBy: args.blocked_by.map(brandString<TeamTaskId>) },
        ...(args.reads && { reads: inputReads(args.reads) }), ...(args.writes && { writes: args.writes }),
        ...args.owner === undefined ? {} : { owner: await ctx.subagents.resolveName(caller, args.owner, exec.signal) },
      }, exec.signal)
      return withOwnerName(task)
    },
  })), 'tool-agent-team.team_task_update')
  ctx.effect(() => tools.register(defineTool({
    name: 'team_schedule_wait', host: 'independent',
    description: 'Lead only. Call alone to wait for a Team event and its strategy. User input or a direct message interrupts the wait with inputPending=true.',
    parameters: {},
    output: jsonOutput(WAIT_RESULT),
    async execute(_args, exec) {
      return ctx.agentTeams.wait(callingAgent(exec.agent, 'team_schedule_wait'), exec.signal)
    },
  })), 'tool-agent-team.team_schedule_wait')
  for (const operation of [...CONTROLS, 'status'] as const) {
    const name = 'team_schedule_' + operation
    let description = 'Lead only: ' + operation + ' automatic dispatch. Finish requires the reviewed revision.'
    if (operation === 'status') description = 'Inspect automatic dispatch and current tree capacity.'
    if (operation === 'finish') description = 'Lead only. Verify the outputs after receiving schedule_review, then finish with its revision.'
    ctx.effect(() => tools.register(defineTool({
      name, host: 'independent', description,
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
    execute({ cursor = 0, limit = 50 }, exec) {
      if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new ToolArgsError(['Use a nonnegative cursor and a limit from 1 to 100'])
      }
      const rows = ctx.agentTeams.listResources(callingAgent(exec.agent, 'team_resource_list'))
      return Promise.resolve({
        resources: rows.slice(cursor, cursor + limit), ...(cursor + limit < rows.length && { nextCursor: cursor + limit }),
      })
    },
  })), 'tool-agent-team.team_resource_list')
  ctx.effect(() => tools.register(defineTool({
    name: 'team_resource_get', host: 'independent', description: 'Inspect a resource by board id, including version, last and previous writer task ids, holders and pending requests.',
    parameters: { id: { type: 'string', required: true } },
    output: jsonOutput(RESOURCE_VIEW),
    isConcurrencySafe: () => true,
    execute(args, exec) {
      const row = ctx.agentTeams.listResources(callingAgent(exec.agent, 'team_resource_get')).find(r => r.id === args.id)
      if (!row) throw new ToolArgsError(['Unknown resource id. Check team_resource_list.'])
      return Promise.resolve(row)
    },
  })), 'tool-agent-team.team_resource_get')
  // Including after registration lets a name conflict fail this plugin at load.
  ctx.tools.include(tools)
  // Agents created before this plugin loaded receive no creation event.
  syncAll()
}
