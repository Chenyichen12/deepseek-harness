/** Shared tasks activity projection and keyed Session panel slot views. */
import { Fragment, useMemo, useRef, useState, type ReactNode } from 'react'
import type { TeamProjection, TeamTaskView } from '@deepseek-ai/dsh-agent-team/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  SessionPanelActivityItem, SessionPanelActivityItemStatus,
} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { NS, TeamKey } from './locales.ts'
import css from './TeamBoard.module.css'

const scheduleLabels = { running: 'status.in_progress', paused: 'paused', review: 'review', finished: 'finished', blocked: 'waiting' } as const

type VisibleTask = TeamTaskView & { status: Exclude<TeamTaskView['status'], 'deleted'> }

/** Synthetic activity id used when the team projection reports a board failure. */
const TEAM_FAILURE_ACTIVITY_ID = '__team_failure__'

const statusKeys = {
  dispatching: 'dispatching', failed: 'failed', pending: 'status.pending', in_progress: 'status.in_progress', completed: 'status.completed',
} satisfies Record<VisibleTask['status'], TeamKey>

const activityStatuses = {
  dispatching: 'running', failed: 'attention', pending: 'waiting', in_progress: 'running', completed: 'done',
} satisfies Record<VisibleTask['status'], SessionPanelActivityItemStatus>

function visibleTasks(team: TeamProjection): VisibleTask[] {
  return team.tasks.filter((task): task is VisibleTask => task.status !== 'deleted')
}

function taskStatus(task: VisibleTask): TeamKey {
  if (task.versionIssues?.length) return 'versionIssues'
  if (task.suspended) return 'suspended'
  if (task.conflicts?.length) return 'conflicts'
  if (task.resourceBlockedBy?.length) return 'resourceDependencies'
  if (task.status === 'pending' && !task.ready) return 'blocked'
  return statusKeys[task.status]
}

/**
 * Project one Session's `agentTeam` projection into `SessionPanelActivityItem` rows.
 * Pending and blocked tasks both report `waiting`. Shared tasks carry no
 * state-change timestamp on the projection, so each row sets
 * `time: null` and the panel omits elapsed/relative times.
 * @param team - the Session's `agentTeam` projection, or undefined.
 * @param t - `agent-team` dictionary translator.
 * @returns activity items, or an empty array while the team is disabled or empty.
 */
export function teamActivities(team: TeamProjection | undefined, t: TranslateNS<typeof NS>): SessionPanelActivityItem[] {
  if (!team?.enabled) return []
  const rows: SessionPanelActivityItem[] = visibleTasks(team).map((task): SessionPanelActivityItem => {
    const owner = task.ownerName ?? task.ownerId ?? t('unowned')
    let status = activityStatuses[task.status]
    if (task.versionIssues?.length) status = 'attention'
    else if (task.suspended) status = 'waiting'
    return {
      id: task.id,
      status,
      text: task.subject,
      time: null,
      action: { kind: 'expand' },
      details: {
        title: task.subject,
        statusText: t(taskStatus(task)),
        description: [t('hover.owner', { name: owner }), ...task.description ? [task.description] : []],
      },
    }
  })
  if (team.failure !== undefined) {
    const message = t('failure', { message: team.failure })
    rows.push({
      id: TEAM_FAILURE_ACTIVITY_ID,
      status: 'attention',
      text: message,
      time: null,
      details: { title: message },
    })
  }
  return rows
}

/** Full props of the shared-tasks expanded item content slot. */
export type TeamTaskContentProps =
  PropsRuntime<'conversation.session.panel.activity.item.content'>
  & PropsLocale<typeof NS>

/**
 * Render the current board overview or an expanded task with its dependencies and resource access.
 * @param props - activity item id, projection hook, and copy.
 * @returns the expanded task details, or null when absent.
 */
export function TeamTaskContent({ itemId, useProjection, t }: TeamTaskContentProps): ReactNode {
  const team = useProjection('agentTeam')
  const paths = useMemo(() => new Map(team?.resources?.map(row => [row.id, row.resource.path])), [team?.resources])
  if (team?.enabled && itemId === '__team_overview__') return <Overview team={team} t={t} paths={paths} />
  const task = team?.enabled === true
    ? visibleTasks(team).find(candidate => candidate.id === itemId)
    : undefined
  if (task === undefined) return null
  const owner = task.ownerName ?? task.ownerId ?? t('unowned')
  return (
    <div className={css.details} data-team-task-details="">
      {task.description && <p className={css.description}>{task.description}</p>}
      <p className={css.owner} data-team-task-owner="">
        <span className={css.ownerLabel}>{t('owner')}: </span>
        <Tooltip label={owner} onlyWhenClipped delayMs={500} portal side="top">
          <span className={css.ownerValue}>{owner}</span>
        </Tooltip>
      </p>
      <TaskInfo task={task} t={t} paths={paths} />
    </div>
  )
}


type Translator = TeamTaskContentProps['t']
type ResourceJump = ReadonlyMap<string, () => void>
type ResourcePaths = ReadonlyMap<string, string>

function TaskInfo({ task, t, paths, jump }: { task: TeamTaskView; t: Translator; paths: ResourcePaths; jump?: ResourceJump }) {
  const lines = [
    ['creator', task.creatorName], ['source', task.parentTaskId],
    ['phase', task.phase],
    ['dependencies', task.blockedBy.join(', ')],
    ['resourceDependencies', task.resourceBlockedBy?.join(', ')],
    ['conflicts', task.conflicts?.map(c => (paths.get(c.resource) ?? c.resource) + ' · ' + c.owner + ' (' + c.taskId + ')').join(', ')],
  ] as const
  function pathLink(path: string) {
    const open = jump?.get(path)
    return open ? <button className={css.link} onClick={open}>{path}</button> : path
  }
  function accessRows(access: Pick<TeamTaskView, 'reads' | 'writes'>) {
    const rows: [TeamKey, TeamTaskView['reads']][] = [
      ['reads', access.reads?.filter(read => read.version !== 'current')],
      ['readsCurrent', access.reads?.filter(read => read.version === 'current')],
      ['writes', access.writes],
    ]
    return rows.map(([key, resources]) => resources?.length ? <div key={key}>
      <strong>{t(key)}</strong>{' '}
      {resources.map(({ path, version, producer }, index) => <Fragment key={path}>
        {index > 0 && ', '}{pathLink(path)}
        {typeof version === 'number' && <> · {t('version', { version })}</>}
        {producer && <> · {t('producer', { task: producer })}</>}
      </Fragment>)}
    </div> : null)
  }
  return <>
    {task.suspended && (!jump || !!task.versionIssues?.length) && <strong>{t('suspended')}</strong>}
    {task.versionIssues?.map(issue => <div key={issue.resource}>
      <strong>{t(issue.reason)}</strong> {paths.get(issue.resource) ?? issue.resource} · {t('currentVersion', { version: issue.version })}
      {issue.lastWriterTaskId && <> · {t('lastWriter')} {issue.lastWriterTaskId}</>}
    </div>)}
    {task.output && <div className={css.description}><strong>{t('output')}</strong> {task.output}</div>}
    {lines.map(([key, value]) => value ? <div key={key}><strong>{t(key)}</strong> {value}</div> : null)}
    {accessRows(task)}
    {task.requestedAccess && <div className={css.branch}>
      <strong>{t('requestedAccess')}</strong>
      {accessRows(task.requestedAccess)}
    </div>}
    {!!task.products?.length && <details>
      <summary>{t('products')} {task.products.length}</summary>
      {task.products.map(({ resource, version, deleted }) => <div key={resource.path}>
        {pathLink(resource.path)} · {t('version', { version })}{deleted && <> · {t('deleted')}</>}
      </div>)}
    </details>}
  </>
}

function Overview({ team, t, paths }: { team: TeamProjection; t: Translator; paths: ResourcePaths }) {
  const [filter, setFilter] = useState('')
  const [tree, setTree] = useState(true)
  const resourceNodes = useRef(new Map<string, HTMLDetailsElement>())
  const filterNode = useRef<HTMLSelectElement>(null)
  const tasks = visibleTasks(team)
  const agents = [...new Set(tasks.flatMap(task => [task.creatorName, task.ownerName]).filter(name => name !== undefined))]
  const { schedule, diagnostics, activity } = team
  const byId = new Map(tasks.map(task => [task.id, task]))
  const rows = team.resources ?? []
  const occupied = rows.filter(row => row.readers.length || row.writers.length).length
  const ids = rows.find(row => row.id === filter)
  const participants = ids && new Set([...ids.readers, ...ids.writers, ...ids.waitingReaders, ...ids.waitingWriters])
  const matches = (task: VisibleTask) => !filter || filter === task.status || (filter === 'conflicts' && task.conflicts?.length)
    || (filter === 'suspended' && task.suspended) || (filter === 'versionIssues' && task.versionIssues?.length)
    || (filter === 'resourceDependencies' && task.resourceBlockedBy?.length)
    || (task.phase && filter === 'phase:' + task.phase)
    || (task.ownerName && filter === 'owner:' + task.ownerName) || (task.creatorName && filter === 'creator:' + task.creatorName)
    || (ids && (participants?.has(task.id)
      || task.products?.some(product => product.resource.path === ids.resource.path)
      || task.versionIssues?.some(issue => issue.resource === ids.id)))
  const jumpToResource = useMemo<ResourceJump>(() => new Map(team.resources?.map(({ resource }) =>
    [resource.path, () => {
      const node = resourceNodes.current.get(resource.path)
      if (node) {
        node.open = true
        node.querySelector('summary')?.focus()
      }
    }])), [team.resources])
  function branch(task: VisibleTask, depth: number): ReactNode {
    return <div key={task.id} className={depth && depth <= 4 ? css.branch : undefined}>
      <details>
        <summary>{task.id} · {task.subject} · {t(taskStatus(task))}</summary>
        <div>{t('owner')} {task.ownerName ?? task.ownerId ?? t('unowned')}</div>
        <TaskInfo task={task} t={t} paths={paths} jump={jumpToResource} />
      </details>
      {tree && !filter && tasks.filter(child => child.parentTaskId === task.id).map(child => branch(child, depth + 1))}
    </div>
  }
  return <div className={css.details} data-team-overview="">
    {schedule?.goal && <div className={css.description}><strong>{t('goal')}</strong><p>{schedule.goal}</p></div>}
    {!!schedule?.plan?.length && <details open>
      <summary>{t('plan')}</summary>
      <ol className={css.milestones}>
        {schedule.plan.map((phase) => {
          const group = tasks.filter(task => task.phase === phase)
          const done = group.filter(task => task.status === 'completed').length
          return <li key={phase}>
            <button className={css.link} disabled={!group.length} onClick={() => {
              setFilter('phase:' + phase)
              filterNode.current?.focus()
            }}>{phase}</button> · {done}/{group.length}
          </li>
        })}
      </ol>
    </details>}
    <progress className={css.progress} aria-label={t('tasks')} max={tasks.length || 1} value={tasks.filter(task => task.status === 'completed').length} />
    {schedule && <div>{t('capacity')} {schedule.running}/{schedule.limit}</div>}
    {diagnostics && <>
      <div>{t('available')} {diagnostics.available} · {t('ready')} {diagnostics.ready}</div>
      <div>{t('resourceDependencies')} {diagnostics.resourceBlocked} · {t('dependencies')} {diagnostics.dependencyBlocked}</div>
      {!!diagnostics.hotspots.length && <details open>
        <summary>{t('hotspots')} {diagnostics.hotspots.length}</summary>
        {diagnostics.hotspots.map(hotspot => <div key={hotspot.resource}>
          <button className={css.link} onClick={() => { setFilter(hotspot.resource); filterNode.current?.focus() }}>
            {paths.get(hotspot.resource) ?? hotspot.resource}
          </button> · {hotspot.writers.join(', ')}
        </div>)}
      </details>}
    </>}
    {!!activity?.length && <details>
      <summary>{t('history')} {activity.length}</summary>
      <ol className={css.history}>
        {activity.slice().reverse().map(entry => <li key={entry.seq}>
          {'status' in entry ? t(scheduleLabels[entry.status]) : <>
            {entry.taskId} · {entry.waiting ? t('waiting') : t('resources')}
            <div>{t('reads')} {entry.reads.join(', ') || '—'}</div>
            <div>{t('writes')} {entry.writes.join(', ') || '—'}</div>
          </>}
        </li>)}
      </ol>
    </details>}
    {schedule?.reason && <div role="status">{schedule.reason}</div>}
    <strong>{t('resources')} {occupied}/{rows.length}</strong>
    {rows.map((row) => {
      const names = (list: typeof row.readers) => list.map(id => byId.get(id)?.ownerName ?? id).join(', ')
      return <details key={row.id} ref={(node) => {
        if (node) resourceNodes.current.set(row.resource.path, node)
        else resourceNodes.current.delete(row.resource.path)
      }}>
        <summary>
          {row.resource.path} · {t('reads')} {row.readers.length} · {t('writes')} {row.writers.length} · {t('version', { version: row.version })}
          {row.deleted && <> · {t('deleted')}</>}
        </summary>
        {row.lastWriterTaskId && <div>{t('lastWriter')} {row.lastWriterTaskId}</div>}
        {row.previousWriterTaskId && <div>{t('previousWriter')} {row.previousWriterTaskId}</div>}
        {!!row.readers.length && <div>{t('reads')} {names(row.readers)}</div>}
        {!!row.writers.length && <div>{t('writes')} {names(row.writers)}</div>}
        {!!row.waitingReaders.length && <div>{t('waiting')} · {t('reads')} {names(row.waitingReaders)}</div>}
        {!!row.waitingWriters.length && <div>{t('waiting')} · {t('writes')} {names(row.waitingWriters)}</div>}
        <button className={css.link} onClick={() => { setFilter(row.id); filterNode.current?.focus() }}>{t('tasks')}</button>
      </details>
    })}
    <div className={css.filters}>
      <select ref={filterNode} aria-label={t('tasks')} value={filter} onChange={(event) => { setFilter(event.target.value) }}>
        <option value="">{t('all')}</option>
        <option value="resourceDependencies">{t('resourceDependencies')}</option>
        <option value="conflicts">{t('conflicts')}</option>
        <option value="suspended">{t('suspended')}</option>
        <option value="versionIssues">{t('versionIssues')}</option>
        {Object.entries(statusKeys).map(([status, label]) => <option key={status} value={status}>{t(label)}</option>)}
        {schedule?.plan?.map(phase => <option key={phase} value={'phase:' + phase}>{t('phase')} · {phase}</option>)}
        {agents.flatMap(agent => (['creator', 'owner'] as const).map(role =>
          <option key={role + agent} value={role + ':' + agent}>{t(role)} · {agent}</option>))}
        {rows.map(row => <option key={row.id} value={row.id}>{row.resource.path}</option>)}
      </select>
      <label><input type="checkbox" checked={tree} disabled={!!filter} onChange={(event) => { setTree(event.target.checked) }} />{t('tree')}</label>
    </div>
    {tasks.filter(task => matches(task) && (filter || !tree || !task.parentTaskId || !byId.has(task.parentTaskId)))
      .map(task => branch(task, 0))}
  </div>
}


/** Keep schedule and resource counts separate from the task activity count.
 * @param team - current root projection.
 * @param t - localized Team labels.
 * @returns one expandable resource summary when available.
 */
export function resourceActivities(team: TeamProjection | undefined, t: Translator): SessionPanelActivityItem[] {
  if (!team?.enabled) return []
  if (team.schedule || team.resources?.length || team.tasks.some(task => task.parentTaskId)) {
    const schedule = team.schedule
    const done = team.tasks.filter(task => task.status === 'completed').length
    const title = [schedule && t(scheduleLabels[schedule.status]), `${done}/${team.tasks.length}`, `${t('resources')} ${team.resources?.length ?? 0}`]
      .filter(Boolean).join(' · ')
    return [{
      id: '__team_overview__', time: null, text: title, action: { kind: 'expand' },
      status: schedule?.status === 'blocked' ? 'attention' : schedule?.status === 'finished' ? 'done' : schedule?.status === 'running' ? 'running' : 'waiting',
      details: { title },
    }]
  }
  return []
}
