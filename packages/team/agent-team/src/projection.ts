/** Team state projected incrementally from committed Session events, with a durable-only client view. */

import { z } from 'zod'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionEventMap, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {
  TeamActivity,
  TeamId,
  TeamProduct,
  TeamSchedule,
  TeamResourceId,
  TeamResourceWait,
  TeamProjection,
  TeamTaskSnapshot,
  TeamTaskView,
} from './types.ts'
import type { TeamTaskId } from './types.ts'
import { DependencyIndex } from './graph/dependencies.ts'
import { covers } from './graph/narrow.ts'
import { advanceProducts, assertProducers } from './graph/products.ts'
import { TeamError } from './error.ts'
import { assertTaskGraphCandidate } from './task-graph.ts'
import { DEFAULT_WRITE_HOTSPOT_THRESHOLD, diagnose } from './diagnostics.ts'
import { access, resourceId, resources } from './resources.ts'
import { milestoneFor, projectTaskView } from './task-view.ts'

const nonNegativeSafeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const positiveSafeInteger = nonNegativeSafeInteger.min(1)
const sessionIdSchema = z.string().min(1).transform(value => brandString<SessionId>(value))
const teamIdSchema = z.string().min(1).transform(value => brandString<TeamId>(value))
const numericTaskIdPattern = /^task-(\d+)$/u
const teamTaskIdSchema = z.string().min(1).refine((value) => {
  const match = numericTaskIdPattern.exec(value)
  return match === null || Number.isSafeInteger(Number(match[1]))
}, { message: 'numeric task id suffix must be a safe integer' }).transform(value => brandString<TeamTaskId>(value))
const resourceIdSchema = z.string().min(1).transform(value => brandString<TeamResourceId>(value))
const resourceSchema = z.object({
  kind: z.literal('path'), path: z.string().min(1).refine(path => !/^(?:[a-z]:|\/)|\\|(?:^|\/)\.{1,2}(?:\/|$)|\/\/|\/$/iu.test(path)),
  type: z.enum(['file', 'directory']),
}).strict()
const readScopeSchema = resourceSchema.extend({ path: z.union([z.literal('.'), resourceSchema.shape.path]) })
const readsSchema = z.array(readScopeSchema.extend({
  version: z.union([z.literal('current'), nonNegativeSafeInteger]).optional(),
  producer: teamTaskIdSchema.optional(),
}).refine(read => (read.version === undefined || read.producer === undefined) &&
  (read.path !== '.' || read.type === 'directory' && read.version === 'current')))
const writeSchema = z.object({
  resource: resourceSchema, version: positiveSafeInteger, deleted: z.literal(true).optional(),
}).strict()
const writeEventSchema = z.object({
  teamId: teamIdSchema, taskId: teamTaskIdSchema,
  writes: z.array(writeSchema.refine(write => write.resource.type === 'file')).min(1),
}).strict() as z.ZodType<SessionEventMap['team/resource-write']>
const productSchema = writeSchema.extend({
  taskId: teamTaskIdSchema, previousWriterTaskId: teamTaskIdSchema.optional(),
}).refine(product => (!product.deleted || product.resource.type === 'file') &&
  (product.version > 1) === (product.previousWriterTaskId !== undefined))
const taskDetails = {
  output: z.string().min(1).max(16_384).optional(),
  phase: z.string().min(1).max(200).optional(),
  createdBy: sessionIdSchema.optional(), creatorName: z.string().optional(), parentTaskId: teamTaskIdSchema.optional(),
  reads: readsSchema.optional(), writes: z.array(resourceSchema).optional(),
}
const statusSchema = z.enum(['running', 'paused', 'blocked', 'review', 'finished'])
const activitySchema = z.array(z.union([
  z.object({ seq: nonNegativeSafeInteger, status: statusSchema }).strict(),
  z.object({
    seq: nonNegativeSafeInteger, taskId: teamTaskIdSchema, waiting: z.boolean(),
    reads: z.array(resourceIdSchema), writes: z.array(resourceIdSchema),
  }).strict(),
]))
const scheduleSchema = z.object({
  writeHotspotThreshold: positiveSafeInteger.min(2).optional(),
  plan: z.array(z.string().min(1).max(200)).optional(),
  goal: z.string().trim().min(1).optional(),
  status: statusSchema,
  running: nonNegativeSafeInteger, limit: positiveSafeInteger, revision: nonNegativeSafeInteger, reason: z.string().optional(),
}).strict() as z.ZodType<TeamSchedule>

function validAccess(value: TeamTaskSnapshot | TeamResourceWait): boolean {
  try {
    access(value)
    return true
  } catch (error: unknown) {
    if (error instanceof TeamError) return false
    throw error
  }
}

const teamTaskSnapshotSchema = (z.object({
  id: teamTaskIdSchema,
  revision: positiveSafeInteger,
  subject: z.string(),
  description: z.string(),
  ...taskDetails,
  status: z.enum(['pending', 'dispatching', 'failed', 'in_progress', 'completed', 'deleted']),
  ownerId: sessionIdSchema.optional(),
  ownerName: z.string().min(1).optional(),
  blockedBy: z.array(teamTaskIdSchema),
  writeScopes: z.array(z.string()),
}).strict().refine(task => task.ownerName === undefined || task.ownerId !== undefined, {
  message: 'task ownerName requires ownerId',
}) as z.ZodType<TeamTaskSnapshot>).refine(validAccess)

const teamSelectorSchema = z.object({ teamId: teamIdSchema }).loose()
const teamEventSelectorSchema = teamSelectorSchema.extend({ version: nonNegativeSafeInteger })

const teamTaskEventSchema = z.object({
  version: z.union([z.literal(2), z.literal(3)]),
  teamId: teamIdSchema,
  task: teamTaskSnapshotSchema,
}).strict() as z.ZodType<SessionEventMap['team/task']>

/**
 * Task board and saved mode selected by durable Team identity. Mode changes
 * preserve the task collection reference.
 */
export interface TeamState {
  /** Saved selection; absent until an explicit selection or historical task. */
  readonly enabled?: boolean
  readonly activity?: TeamActivity[]
  readonly schedule?: TeamSchedule
  readonly waits?: readonly TeamResourceWait[]
  /** Latest file and ancestor directory versions per writer, including released grants. */
  readonly products?: readonly TeamProduct[]
  readonly id: TeamId
  readonly tasks: readonly TeamTaskSnapshot[]
  readonly nextTaskNumber: number
}

/**
 * Construct empty state for one Team identity.
 * @param rootId - root Session identity.
 * @param inheritedEventCount - inherited prefix excluded from the new root's Team mode; defaults to zero.
 * @returns empty Team state.
 */
export function emptyTeamState(rootId: SessionId, inheritedEventCount = 0): TeamProjectionState {
  return {
    inheritedEventCount,
    id: brandString<TeamId>(rootId),
    tasks: [],
    nextTaskNumber: 1,
  }
}

/** Checkpoint-safe state for the Team owned by the projected Session. */
export interface TeamProjectionState extends TeamState {
  readonly inheritedEventCount: number
  readonly failure?: string
}

const waitSchema = (z.object({
  taskId: teamTaskIdSchema, revision: positiveSafeInteger, reads: readsSchema, writes: z.array(resourceSchema),
  suspended: z.literal(true).optional(),
}).strict() as z.ZodType<TeamResourceWait>).refine(validAccess)
const waitEventSchema = z.object({ teamId: teamIdSchema, request: waitSchema }).strict()
const teamModeSchema = z.object({ enabled: z.boolean() }).strict()

const teamProjectionEntrySchema = z.object({
  inheritedEventCount: nonNegativeSafeInteger,
  enabled: z.boolean().optional(),
  schedule: scheduleSchema.optional(),
  activity: activitySchema.optional(),
  waits: z.array(waitSchema).optional(),
  products: z.array(productSchema).optional(),
  id: teamIdSchema,
  tasks: z.array(teamTaskSnapshotSchema),
  nextTaskNumber: positiveSafeInteger,
  failure: z.string().optional(),
}).strict() as z.ZodType<TeamProjectionState>

/** Decode one persisted Team value and retain the schema failure as its cause. */
function parsePersisted<T>(type: 'team/task' | 'team/mode' | 'team/resource-wait' | 'team/resource-write',
  schema: z.ZodType<T>, value: unknown): T {
  try {
    return schema.parse(value)
  } catch (error: unknown) {
    throw new TeamError(`persisted Agent Teams ${type} payload is invalid`, 'TEAM_STATE_CORRUPT', { cause: error })
  }
}

function recordAccess(state: TeamProjectionState, seq: number, taskId: TeamTaskId,
  request: TeamTaskSnapshot | TeamResourceWait, waiting: boolean) {
  const { reads, writes } = access(request)
  return [...(state.activity ?? []), { seq, taskId, waiting, reads: reads.map(resourceId), writes: writes.map(resourceId) }]
}

/** File versions come from the writer. Each mutation also advances every enclosing directory once. */
function recordWrites(state: TeamProjectionState, { taskId, writes }: SessionEventMap['team/resource-write']): TeamProjectionState {
  const task = state.tasks.find(candidate => candidate.id === taskId)
  if (task?.status !== 'in_progress' || !task.ownerId || state.waits?.some(wait => wait.taskId === taskId && wait.suspended)) {
    throw new TeamError('A recorded write requires an active Team task', 'TEAM_STATE_CORRUPT')
  }
  const grant = access(task)
  const products = state.products ?? []
  for (const write of writes) {
    if (!grant.writes.some(scope => covers(scope, write.resource))) {
      throw new TeamError(`Recorded write outside Team task "${taskId}" grants`, 'TEAM_STATE_CORRUPT')
    }
  }
  const { changed } = advanceProducts(products, taskId, writes)
  const retained = products.filter(product => product.taskId !== taskId || !changed.has(resourceId(product.resource)))
  return { ...state, products: [...retained, ...changed.values()], tasks: [...state.tasks] }
}

function applyProjectionEvent(state: TeamProjectionState, event: SessionEvent): TeamProjectionState {
  try {
    if (event.type === 'team/mode') {
      if (event.seq < state.inheritedEventCount) return state
      return { ...state, ...parsePersisted(event.type, teamModeSchema, event.data) }
    }
    if ((event.type === 'team/resource-write' || event.type === 'team/resource-wait') && state.failure === undefined) {
      if (parsePersisted(event.type, teamSelectorSchema, event.data).teamId !== state.id) return state
      if (event.type === 'team/resource-write') {
        return recordWrites(state, parsePersisted(event.type, writeEventSchema, event.data))
      }
      const { request } = parsePersisted(event.type, waitEventSchema, event.data)
      const target = state.tasks.find(t => t.id === request.taskId)
      if (target?.status !== 'in_progress' || target.revision !== request.revision) {
        throw new TeamError('Invalid Team resource request', 'TEAM_STATE_CORRUPT')
      }
      assertProducers(state.tasks, request.taskId, request.reads)
      return {
        ...state, activity: recordAccess(state, event.seq, request.taskId, request, true), tasks: [...state.tasks],
        waits: [...(state.waits ?? []).filter(w => w.taskId !== request.taskId), request],
      }
    }
    if (event.type === 'team/schedule' && state.failure === undefined) {
      const data = z.object({ teamId: teamIdSchema, schedule: scheduleSchema }).strict().parse(event.data)
      if (data.teamId !== state.id) return state
      const { status } = data.schedule
      const activity = state.schedule?.status === status ? state.activity
        : [...(state.schedule?.status === 'finished' ? [] : state.activity ?? []), { seq: event.seq, status }]
      return { ...state, schedule: data.schedule, ...(activity && { activity }) }
    }
    if (state.failure !== undefined || event.type !== 'team/task') return state
    const selector = parsePersisted(event.type, teamEventSelectorSchema, event.data)
    if (selector.teamId !== state.id) return state
    if (selector.version !== 2 && selector.version !== 3) {
      throw new Error(`unsupported Agent Teams event version ${String(selector.version)}`)
    }
    const { task } = parsePersisted(event.type, teamTaskEventSchema, event.data)
    if (selector.version === 3 && (task.status === 'dispatching' || task.status === 'in_progress') && !task.ownerId) {
      throw new Error('An assigned Team task requires an owner')
    }
    const next = applyTask(state, task)
    const previous = state.tasks.find(t => t.id === task.id)
    if (previous && (JSON.stringify(access(previous)) !== JSON.stringify(access(task)) ||
      state.waits?.some(w => w.taskId === task.id))) {
      return { ...next, activity: recordAccess(state, event.seq, task.id, task, false) }
    }
    return next
  } catch (error: unknown) {
    /* v8 ignore next -- the owned Team transition throws Error instances. */
    return { ...state, failure: state.failure ?? (error instanceof Error ? error.message : String(error)) }
  }
}

function replaceAt<T>(items: readonly T[], index: number, item: T): T[] {
  const next = [...items]
  if (index < 0) next.push(item)
  else next[index] = item
  return next
}

function applyTask(state: TeamProjectionState, task: TeamTaskSnapshot): TeamProjectionState {
  const index = state.tasks.findIndex(candidate => candidate.id === task.id)
  const prior = state.tasks[index]
  if (prior === undefined && task.revision !== 1) {
    throw new Error(`team task "${task.id}" must begin at revision 1`)
  }
  if (prior !== undefined && task.revision !== prior.revision + 1) {
    throw new Error(`team task "${task.id}" revision is not contiguous`)
  }
  if (task.parentTaskId && task.parentTaskId !== prior?.parentTaskId &&
    (prior || !state.tasks.some(parent => parent.id === task.parentTaskId && parent.status !== 'deleted'))) {
    throw new Error('Invalid Team task source')
  }
  assertProducers(state.tasks, task.id, task.reads ?? [])
  assertTaskGraphCandidate(state.tasks, task)
  let nextTaskNumber = state.nextTaskNumber
  const match = numericTaskIdPattern.exec(task.id)
  if (match !== null) {
    const number = Number(match[1])
    nextTaskNumber = Math.max(
      nextTaskNumber,
      number === Number.MAX_SAFE_INTEGER ? number : number + 1,
    )
  }
  const schedule = state.schedule && { ...state.schedule, revision: state.schedule.revision + 1 }
  if (schedule?.status === 'review' || schedule?.status === 'blocked') {
    schedule.status = 'running'
    delete schedule.reason
  }
  return {
    ...state,
    ...(state.waits && { waits: state.waits.filter(w => w.taskId !== task.id) }),
    ...(schedule && { schedule }),
    enabled: state.enabled ?? true, tasks: replaceAt(state.tasks, index, task), nextTaskNumber,
  }
}

const teamTaskViewSchema = z.object({
  id: teamTaskIdSchema,
  revision: positiveSafeInteger,
  subject: z.string(),
  description: z.string(),
  ...taskDetails,
  products: z.array(writeSchema).optional(),
  requestedAccess: z.object({ reads: readsSchema, writes: z.array(resourceSchema) }).strict().optional(),
  suspended: z.literal(true).optional(),
  versionIssues: z.array(z.object({
    resource: resourceIdSchema, version: nonNegativeSafeInteger, lastWriterTaskId: teamTaskIdSchema.optional(),
    reason: z.enum(['superseded', 'missing', 'deleted']),
  }).strict()).optional(),
  status: z.enum(['pending', 'dispatching', 'failed', 'in_progress', 'completed', 'deleted']),
  blockedBy: z.array(teamTaskIdSchema),
  writeScopes: z.array(z.string()),
  ownerId: sessionIdSchema.optional(),
  ownerName: z.string().min(1).optional(),
  ready: z.boolean(),
  resourceBlockedBy: z.array(teamTaskIdSchema).optional(),
  conflicts: z.array(z.object({
    resource: resourceIdSchema, taskId: teamTaskIdSchema, owner: z.string(), access: z.enum(['read', 'write']),
  }).strict()).optional(),
  writeScopeWarnings: z.array(z.string()),
}).strict() as z.ZodType<TeamTaskView>

const teamProjectionSchema = z.object({
  activity: activitySchema.optional(),
  diagnostics: z.object({
    available: nonNegativeSafeInteger, ready: nonNegativeSafeInteger, resourceBlocked: nonNegativeSafeInteger,
    dependencyBlocked: nonNegativeSafeInteger,
    hotspots: z.array(z.object({ resource: resourceIdSchema, writers: z.array(teamTaskIdSchema) }).strict()),
  }).strict().optional(),
  enabled: z.boolean(),
  tasks: z.array(teamTaskViewSchema),
  schedule: scheduleSchema.optional(),
  resources: z.array(z.object({
    id: resourceIdSchema, resource: readScopeSchema, readers: z.array(teamTaskIdSchema), writers: z.array(teamTaskIdSchema),
    version: nonNegativeSafeInteger, lastWriterTaskId: teamTaskIdSchema.optional(),
    previousWriterTaskId: teamTaskIdSchema.optional(), deleted: z.literal(true).optional(),
    waitingReaders: z.array(teamTaskIdSchema), waitingWriters: z.array(teamTaskIdSchema),
  }).strict()).optional(),
  failure: z.string().optional(),
}).strict() as z.ZodType<TeamProjection>

/** Client views keyed by their task collection and checked against the saved mode. */
const teamProjectionViews = new WeakMap<readonly TeamTaskSnapshot[], TeamProjection>()

function buildTeamProjection(state: TeamProjectionState): TeamProjection {
  const graph = new DependencyIndex(state.tasks, state.waits, state.products)
  const hasResources = state.products?.length || state.waits?.length ||
    state.tasks.some(t => t.reads?.length || t.writeScopes.length || t.writes?.length)
  return {
    enabled: state.enabled === true,
    ...(state.activity && { activity: state.activity }),
    ...(state.schedule && {
      schedule: { ...state.schedule },
      diagnostics: diagnose(state, Math.max(0, state.schedule.limit - state.schedule.running),
        state.schedule.writeHotspotThreshold ?? DEFAULT_WRITE_HOTSPOT_THRESHOLD, graph),
    }),
    ...(hasResources && { resources: resources(graph, state.waits) }),
    tasks: state.tasks
      .filter(task => task.status !== 'deleted')
      .map((task) => {
        const view = projectTaskView(state, task, graph)
        const milestone = milestoneFor(state.schedule?.plan, task.phase)
        return milestone ? { ...view, phase: milestone } : view
      }),
    ...state.failure === undefined ? {} : { failure: state.failure },
  }
}

/**
 * Durable client view of one Team state, reused while tasks and mode remain unchanged.
 * A task-board failure retains the last valid tasks; mode selections still apply.
 * @param state - current Team state.
 * @returns the saved selection and non-deleted task board, plus any projection failure.
 */
export function teamProjectionView(state: TeamProjectionState): TeamProjection {
  if (state.failure !== undefined) return buildTeamProjection(state)
  let view = teamProjectionViews.get(state.tasks)
  if (view === undefined || view.schedule?.revision !== state.schedule?.revision || view.enabled !== (state.enabled === true)) {
    view = buildTeamProjection(state)
    teamProjectionViews.set(state.tasks, view)
  }
  return view
}

/**
 * Team projection selected by the projected Session identity; the wire view
 * carries the selection and task board. Current subagents are
 * supplied separately by the existing `subagentCatalog` projection.
 * Earlier checkpoints rebuild from the task journal.
 */
export const teamProjectionDefinition = {
  key: 'agentTeam',
  stateVersion: 11,
  stateSchema: teamProjectionEntrySchema,
  init: (header, inheritedEventCount: SessionLogOffset) => emptyTeamState(header.id, inheritedEventCount),
  apply: applyProjectionEvent,
  wire: { viewSchema: teamProjectionSchema, view: teamProjectionView },
} satisfies ProjectionDefinition<'agentTeam', TeamProjectionState>
