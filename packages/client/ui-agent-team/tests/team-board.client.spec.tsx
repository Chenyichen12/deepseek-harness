// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TeamProjection, TeamTaskId, TeamTaskView as TeamTask } from '@deepseek-ai/dsh-agent-team/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import {
  teamActivities, resourceActivities, TeamTaskContent,
  type TeamTaskContentProps,
} from '../src/client/TeamBoard.tsx'
import { en, zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const SESSION = 'root-session-id' as SessionId
const WORKER = 'worker-id' as SessionId
const TASK_1 = 'task-1' as TeamTaskId
const TASK_2 = 'task-2' as TeamTaskId
const t = makeTranslate(zh, commonZh) as TeamTaskContentProps['t']

const baseTask: TeamTask = {
  id: TASK_1,
  revision: 1,
  subject: 'Implement runtime',
  description: 'Build the Team runtime',
  status: 'in_progress',
  ownerId: SESSION,
  ownerName: 'lead',
  blockedBy: [],
  writeScopes: ['src'],
  ready: false,
  writeScopeWarnings: ['write scopes overlap with task-2'],
}

function useProjectionOf(team: TeamProjection | undefined): TeamTaskContentProps['useProjection'] {
  return ((_key: 'agentTeam', selector?: (value: TeamProjection | undefined) => unknown) =>
    selector === undefined ? team : selector(team))
}

function enableTooltips(): void {
  class TooltipObserver implements ResizeObserver {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element): void {
      const size = { inlineSize: 160, blockSize: 30 }
      this.callback([{
        target, borderBoxSize: [size], contentBoxSize: [size], devicePixelContentBoxSize: [size], contentRect: new DOMRect(),
      }], this)
    }
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', TooltipObserver)
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })))
}

describe('teamActivities', () => {
  it('returns empty when team is undefined or disabled, and filters deleted tombstones', () => {
    expect(teamActivities(undefined, t)).toEqual([])
    expect(teamActivities({ enabled: false, tasks: [baseTask] }, t)).toEqual([])
    expect(teamActivities({ enabled: true, tasks: [{ ...baseTask, status: 'deleted' }] }, t)).toEqual([])
  })

  it('projects active, pending (ready and blocked), completed tasks, and board failures into SessionPanelActivity rows', () => {
    const { ownerId: _ownerId, ownerName: _ownerName, ...unowned } = baseTask
    const rows = teamActivities({
      enabled: true,
      tasks: [
        { ...unowned, id: 'blocked' as TeamTaskId, subject: 'Blocked', status: 'pending', ready: false, description: '' },
        { ...baseTask, id: 'pending' as TeamTaskId, subject: 'Pending', status: 'pending', ready: true },
        { ...baseTask, id: TASK_1, subject: 'Active', status: 'in_progress' },
        { ...baseTask, id: TASK_2, subject: 'Done', status: 'completed' },
        { ...baseTask, id: 'del' as TeamTaskId, subject: 'Deleted', status: 'deleted' },
      ],
      failure: 'revision is not contiguous',
    }, t)

    expect(rows.map(r => [r.id, r.status, r.time, r.action])).toEqual([
      ['blocked', 'waiting', null, { kind: 'expand' }],
      ['pending', 'waiting', null, { kind: 'expand' }],
      [TASK_1, 'running', null, { kind: 'expand' }],
      [TASK_2, 'done', null, { kind: 'expand' }],
      ['__team_failure__', 'attention', null, undefined],
    ])
    expect(rows[0]!.details).toEqual({
      title: 'Blocked',
      statusText: zh.blocked,
      description: [`负责人：${zh.unowned}`],
    })
    expect(rows[1]!.details).toEqual({
      title: 'Pending',
      statusText: zh['status.pending'],
      description: ['负责人：lead', baseTask.description],
    })
    expect(rows[4]!.text).toBe('任务记录无效：revision is not contiguous')
    expect(rows[4]!.details).toEqual({ title: '任务记录无效：revision is not contiguous' })
  })
})

describe('TeamTaskContent', () => {
  it('separates explicit and inferred dependencies and follows changes to read versions', () => {
    const shared = { kind: 'path', type: 'file', path: 'src/common.ts' } as const
    const task: TeamTask = {
      ...baseTask, status: 'pending', blockedBy: [TASK_2], resourceBlockedBy: ['task-3' as TeamTaskId],
      reads: [{ ...shared, version: 'current' }, { ...shared, path: 'src/output.ts' }],
    }
    const team: TeamProjection = { enabled: true, tasks: [task] }
    const view = render(<TeamTaskContent {...{ itemId: TASK_1, useProjection: useProjectionOf(team), t } as TeamTaskContentProps} />)
    expect(teamActivities(team, t)[0]?.details?.statusText).toBe(zh.resourceDependencies)
    expect(screen.getByText(zh.dependencies).parentElement?.textContent).toBe('显式依赖 task-2')
    expect(screen.getByText(zh.resourceDependencies).parentElement?.textContent).toBe('资源依赖 task-3')
    expect(screen.getByText(zh.readsCurrent).parentElement?.textContent).toBe('读取当前版本 src/common.ts')
    expect(screen.getByText(zh.reads).parentElement?.textContent).toBe('读取 src/output.ts')

    const next = { enabled: true, tasks: [{ ...task, reads: [shared], resourceBlockedBy: [] }] }
    view.rerender(<TeamTaskContent {...{ itemId: TASK_1, useProjection: useProjectionOf(next), t } as TeamTaskContentProps} />)
    expect(screen.queryByText(zh.resourceDependencies)).toBeNull()
    expect(screen.queryByText(zh.readsCurrent)).toBeNull()
    expect(screen.getByText(zh.reads).parentElement?.textContent).toBe('读取 src/common.ts')
    expect(teamActivities(next, t)[0]?.details?.statusText).toBe(zh.blocked)
  })

  it('renders description before owner, omits empty description, falls back to ownerId or unowned, and returns null when absent', () => {
    const { ownerName: _ownerName, ...withoutName } = baseTask
    const { ownerId: _ownerId, ...unowned } = withoutName
    const team: TeamProjection = {
      enabled: true,
      tasks: [
        baseTask,
        { ...withoutName, id: TASK_2, description: '', ownerId: WORKER },
        { ...unowned, id: 't3' as TeamTaskId, description: '' },
      ],
    }
    const view = render(
      <TeamTaskContent
        {...{ itemId: TASK_1, useProjection: useProjectionOf(team), t } as TeamTaskContentProps}
      />,
    )
    const details = view.container.querySelector('[data-team-task-details]')!
    expect(details.querySelectorAll('p')).toHaveLength(2)
    expect(details.querySelector('p')?.textContent).toBe(baseTask.description)
    expect(details.querySelector('[data-team-task-owner]')?.textContent).toBe(`${zh.owner}: lead`)

    view.rerender(
      <TeamTaskContent
        {...{ itemId: TASK_2, useProjection: useProjectionOf(team), t: makeTranslate(en) as TeamTaskContentProps['t'] } as TeamTaskContentProps}
      />,
    )
    expect(view.container.querySelectorAll('p')).toHaveLength(1)
    expect(view.container.querySelector('[data-team-task-owner]')?.textContent).toBe(`${en.owner}: ${WORKER}`)

    view.rerender(
      <TeamTaskContent
        {...{ itemId: 't3', useProjection: useProjectionOf(team), t } as TeamTaskContentProps}
      />,
    )
    expect(view.container.querySelector('[data-team-task-owner]')?.textContent).toBe(`${zh.owner}: ${zh.unowned}`)

    view.rerender(
      <TeamTaskContent
        {...{ itemId: 'missing', useProjection: useProjectionOf(undefined), t } as TeamTaskContentProps}
      />,
    )
    expect(view.container.innerHTML).toBe('')
  })

  it('shows a tooltip when the owner value is clipped', () => {
    vi.useFakeTimers()
    enableTooltips()
    const ownerId = '8c0404a0-4c67-48ab-9513-50b4a755d6de' as SessionId
    const { ownerName: _ownerName, ...withoutName } = baseTask
    const team: TeamProjection = {
      enabled: true,
      tasks: [{ ...withoutName, ownerId }],
    }
    render(
      <TeamTaskContent
        {...{ itemId: TASK_1, useProjection: useProjectionOf(team), t } as TeamTaskContentProps}
      />,
    )
    const owner = screen.getByText(ownerId)
    vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(240)
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(80)
    fireEvent.pointerEnter(owner)
    act(() => { vi.advanceTimersByTime(500) })
    expect(screen.getByRole('tooltip').textContent).toBe(ownerId)
  })
})

describe('Resource overview', () => {
  it('filters tasks awaiting a planned producer and links current reads to their resource', () => {
    const resource = { kind: 'path', type: 'file', path: 'src/base.ts' } as const
    const team: TeamProjection = {
      enabled: true,
      tasks: [
        baseTask,
        { ...baseTask, id: TASK_2, subject: 'Inspect changes', status: 'pending', resourceBlockedBy: [TASK_1],
          reads: [{ ...resource, version: 'current' }] },
      ],
      resources: [{
        id: 'path:src/base.ts' as NonNullable<TeamProjection['resources']>[number]['id'], resource,
        readers: [], writers: [], waitingReaders: [TASK_2], waitingWriters: [],
      }],
    }
    const translate = makeTranslate(en) as TeamTaskContentProps['t']
    const itemId = resourceActivities(team, translate)[0]!.id
    render(<TeamTaskContent {...{ itemId, useProjection: useProjectionOf(team), t: translate } as TeamTaskContentProps} />)
    const filter = screen.getByRole('option', { name: en.resourceDependencies }) as HTMLOptionElement
    fireEvent.change(screen.getByRole('combobox'), { target: { value: filter.value } })
    expect(screen.queryByText(/Implement runtime/)).toBeNull()
    fireEvent.click(screen.getByText(/Inspect changes/))
    const jump = screen.getByRole('button', { name: resource.path })
    expect(jump.parentElement?.textContent).toContain(en.readsCurrent)
    fireEvent.click(jump)
    expect(document.activeElement?.textContent).toContain('src/base.ts · Reads 0 · Writes 0')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'conflicts' } })
    expect(screen.queryByText(/Inspect changes/)).toBeNull()
  })

  it('shows occupancy, task sources and holder filters in the shared panel', () => {
    const team: TeamProjection = {
      enabled: true,
      schedule: { status: 'running', revision: 3, running: 1, limit: 8, goal: 'Deliver the worker', plan: ['Design: ready', 'Verify'] },
      diagnostics: {
        ready: 0, available: 7, dependencyBlocked: 0, resourceBlocked: 1,
        hotspots: [{ resource: 'path:src' as NonNullable<TeamProjection['resources']>[number]['id'], writers: [TASK_1, TASK_2] }],
      },
      activity: [{ seq: 1, status: 'running' }],
      tasks: [
        { ...baseTask, creatorName: 'lead', phase: 'Design: ready', output: 'Interface ready' },
        { ...baseTask, id: TASK_2, subject: 'Test the worker', status: 'pending', parentTaskId: TASK_1, creatorName: 'reviewer' },
      ],
      resources: [{
        id: 'path:src' as NonNullable<TeamProjection['resources']>[number]['id'],
        resource: { kind: 'path', type: 'directory', path: 'src' },
        readers: [TASK_1], writers: [], waitingReaders: [], waitingWriters: [TASK_2],
      }],
    }
    const itemId = resourceActivities(team, t)[0]!.id
    const view = render(<TeamTaskContent {...{ itemId, useProjection: useProjectionOf(team), t } as TeamTaskContentProps} />)
    expect(view.container.textContent).toContain('Deliver the worker')
    expect(view.container.textContent).toContain('Interface ready')
    fireEvent.click(screen.getByRole('button', { name: 'Design: ready' }))
    expect(view.container.textContent).not.toContain('Test the worker')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } })
    expect(view.container.textContent).toContain(t('hotspots'))
    expect(view.container.textContent).toContain(t('history'))
    expect(view.container.textContent).toContain('1/8')
    expect(view.container.textContent).toContain('Test the worker')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'creator:reviewer' } })
    expect(view.container.textContent).not.toContain('Implement runtime')
    expect(view.container.textContent).toContain('Test the worker')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'path:src' } })
    expect(view.container.textContent).toContain('Implement runtime')
  })
})
