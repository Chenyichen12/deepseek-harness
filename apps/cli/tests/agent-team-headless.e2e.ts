import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { describe, expect, it } from 'vitest'
import { resolveExampleLaunch } from '@deepseek-ai/dsh-loader-smoke'
import type { TeamSchedule, TeamTaskSnapshot } from '@deepseek-ai/dsh-agent-team'

const dshBinScript = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const measureHandoffs = process.env.DSH_TEAM_HOLD_METRICS === '1'
const fixturePlugin = new URL('./profiles/headless/tests/fixtures/team-llm.mjs', import.meta.url).href

function records(content: string): Record<string, unknown>[] {
  return content.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}

interface TeamRunOptions {
  hold?: { budgetMs: number; workMs: number; proactive: boolean }
  maxActiveSubagents?: number
}

async function runTeam(cwd: string, prompt: string, { hold, maxActiveSubagents }: TeamRunOptions = {}) {
  const home = join(cwd, '.dsh')
  const sessions = join(home, 'sessions')
  const profileDir = join(home, 'profiles', 'headless')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-headless',
    private: true,
    dependencies: {},
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/dsh-base',
          '@deepseek-ai/dsh-headless',
        ],
      },
    },
  }, undefined, 2) + '\n')
  await writeFile(join(profileDir, 'cordis.patch.yml'), [
    '- id: llm-deepseek',
    '  disabled: true',
    ...(maxActiveSubagents === undefined ? [] : [
      '- id: subagent',
      '  config:',
      `    maxActiveSubagents: ${maxActiveSubagents}`,
    ]),
    ...(hold === undefined ? [] : [
      '- id: agent-team',
      '  config:',
      '    resourceReviewMinMs: 50',
      `    resourceReviewBudgetMs: ${hold.budgetMs}`,
    ]),
    '- id: session-persistence-jsonl',
    '  config:',
    `    root: ${JSON.stringify(sessions)}`,
    '    compression: none',
    '- insert:',
    '    - id: team-fixture-llm',
    `      name: ${JSON.stringify(fixturePlugin)}`,
    ...(hold === undefined ? [] : [
      '      config:',
      '        holdScenario:',
      // Functional checks synchronize the message on slow machines. Timed runs leave the worker free to finish.
      `          synchronizeReview: ${!measureHandoffs && hold.budgetMs > 0 && !hold.proactive}`,
      `          proactive: ${hold.proactive}`,
      `          workMs: ${hold.workMs}`,
    ]),
    '',
  ].join('\n'))
  const launch = resolveExampleLaunch({
    srcBin: dshBinScript,
    configArgs: ['--profile', 'headless', '--approval-policy', 'never', prompt],
    sourceImport: 'tsx/esm',
    tsconfigPath,
    env: {
      ...Object.fromEntries(['PATH', 'SystemRoot', 'PATHEXT', 'ComSpec', 'TMP', 'TEMP', 'TMPDIR'].map(key => [key, process.env[key]])),
      HOME: cwd,
      USERPROFILE: cwd,
      APPDATA: home,
      LOCALAPPDATA: home,
      DSH_HOME: home,
      DSH_AGENTS_HOME: join(cwd, '.agents'),
      DSH_TELEMETRY_DISABLED: '1',
      DEEPSEEK_API_KEY: '',
      NODE_OPTIONS: [
        '--disable-warning=ExperimentalWarning',
        '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
      ].filter(Boolean).join(' '),
    },
  })
  const result = await execa(launch.command, launch.args, {
    cwd,
    extendEnv: false,
    env: launch.env,
    input: '',
    timeout: 90_000,
    killSignal: 'SIGKILL',
    reject: false,
  })
  expect(result.timedOut).toBe(false)
  expect(result.signal).toBeUndefined()
  expect(
    result.exitCode,
    `dsh headless profile exited unexpectedly.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  ).toBe(0)
  expect(result.stderr).toBe('')
  const files = (await readdir(sessions, { recursive: true }))
    .filter(file => file.endsWith('.jsonl'))
  const logs = await Promise.all(files.map(file => readFile(join(sessions, file), 'utf8')))
  const parsed = logs.map(records)
  return { stdout: result.stdout, parsed }
}

/** Match the Lead's model-visible decisions to the wait calls in its persisted session. */
function waitEvents(log: Record<string, unknown>[]) {
  const ids = new Set<string>()
  const events: unknown[] = []
  for (const { type, data } of log) {
    if (type === 'user/message') expect(data).not.toMatchObject({ source: { kind: 'team-notice' } })
    if (type === 'tool/call') {
      const { name, callId } = data as { name: string; callId: string }
      if (name === 'team_schedule_wait') ids.add(callId)
    }
    if (type !== 'tool/result') continue
    const { message } = data as { message: { toolCallId: string; content: { type: string; text?: string }[] } }
    if (!ids.has(message.toolCallId)) continue
    const text = message.content.find(block => block.type === 'text')?.text
    if (!text) throw new Error('Missing Lead decision')
    events.push((JSON.parse(text) as { event: unknown }).event)
  }
  expect(events).toHaveLength(ids.size)
  return events
}

/** All offsets use the first task's publication in the Lead log. Revisions keep the same execution interval. */
function holdMetrics(log: Record<string, unknown>[]) {
  const events = log.filter(e => e.type === 'team/task').map(e => ({
    time: Number(e.time), task: (e.data as { task: TeamTaskSnapshot }).task,
  }))
  const start = events[0]!.time
  const tasks = ['task-1', 'task-2', 'task-3'].map((id) => {
    const when = (status: TeamTaskSnapshot['status']) => {
      const event = events.find(e => e.task.id === id && e.task.status === status)
      if (!event) throw new Error(`Missing ${status} transition for ${id}`)
      return event.time - start
    }
    return { id, publishedMs: when('pending'), dispatchedMs: when('dispatching'),
      startedMs: when('in_progress'), completedMs: when('completed') }
  })
  const active = new Set<string>()
  let peak = 0
  for (const { task } of events) {
    if (task.status === 'in_progress') active.add(task.id)
    if (task.status === 'completed') active.delete(task.id)
    peak = Math.max(peak, active.size)
  }
  const elapsedMs = Math.max(...tasks.map(task => task.completedMs))
  const activeMs = tasks.reduce((sum, task) => sum + task.completedMs - task.startedMs, 0)
  const queueMs = tasks.slice(1).reduce((sum, task) => sum + task.dispatchedMs - task.publishedMs, 0)
  const overlapMs = Math.max(0, Math.min(...tasks.map(t => t.completedMs)) - Math.max(...tasks.map(t => t.startedMs)))
  const releaseIndex = events.findIndex(e => e.task.id === 'task-1' && (e.task.status === 'completed' ||
    e.task.status === 'in_progress' && !e.task.writes?.some(resource => resource.path === 'shared.js')))
  if (releaseIndex < 0) throw new Error('Missing release of shared.js')
  // Compare log order even when timestamps on adjacent grants have the same millisecond.
  const beforeRelease = events.slice(0, releaseIndex).filter(e => e.task.id !== 'task-1')
  const blockedReaders = beforeRelease.filter(e => e.task.status === 'pending').length
  const conflictingGrants = beforeRelease.filter(e => e.task.status === 'dispatching').length
  const releaseMs = events[releaseIndex]!.time - start
  const blockedMs = tasks.slice(1).reduce((sum, task) => sum + Math.max(0, releaseMs - task.publishedMs), 0)
  const deniedChanges = log.filter(event => event.type === 'team/resource-wait').length
  return { tasks, elapsedMs, peak, activeMs, meanActive: elapsedMs > 0 ? activeMs / elapsedMs : null,
    releaseMs, queueMs, blockedMs, overlapMs, blockedReaders, conflictingGrants, deniedChanges }
}

describe('dsh run with Agent Teams enabled', () => {
  it('runs readers pinned by producer and version together before replacing the file for the default reader', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-team-versioned-reads-'))
    try {
      const { stdout, parsed } = await runTeam(cwd, 'TEAM_VERSIONED_READS', { maxActiveSubagents: 2 })
      expect(stdout).toContain('TEAM_VERSIONED_READS_OK')
      expect(await readFile(join(cwd, 'counter.txt'), 'utf8')).toBe('counter = 8\n')
      expect(await readFile(join(cwd, 'observed.txt'), 'utf8')).toBe('observed = 7\n')
      const root = parsed.find(log => log[0]?.parentSession === undefined)!
      expect(waitEvents(root)).toMatchObject([{ sequence: 1, kind: 'schedule_review' }])
      expect(root.some(event => event.type === 'team/resource-wait')).toBe(false)
      const revisions = root.flatMap((event, pos) => event.type === 'team/task'
        ? [{ pos, ...(event.data as { task: TeamTaskSnapshot }).task }] : [])
      expect(revisions.every(task => task.blockedBy.length === 0)).toBe(true)
      // An idle worker can exit during the reservation flush, before receiving its next assignment.
      const reservations = revisions.filter(task => task.status === 'dispatching')
      for (const reservation of reservations) {
        const next = revisions.find(task => task.id === reservation.id && task.revision === reservation.revision + 1)
        if (next?.status === 'pending') expect(next.ownerId).toBeUndefined()
        else expect(next).toMatchObject({ status: 'in_progress', ownerId: reservation.ownerId })
      }
      const reservedAt = (id: string) => reservations.find(task => task.id === id)!.pos
      const started = revisions.filter(task => task.status === 'in_progress')
      expect(started).toHaveLength(5)
      expect(started[0]!.id).toBe('task-1')
      expect(started.slice(3).map(task => task.id)).toEqual(['task-2', 'task-5'])
      const completed = revisions.filter(task => task.status === 'completed')
      expect(completed.map(task => task.output)).toEqual(['7', '7', '7', '8', '8'])
      const counter = { kind: 'path', type: 'file', path: 'counter.txt' }
      const receipt = { ...counter, path: 'observed.txt' }
      const readers = started.slice(1, 3).sort((a, b) => a.id.localeCompare(b.id))
      expect(readers).toMatchObject([
        { id: 'task-3', reads: [{ ...counter, producer: 'task-1' }] },
        { id: 'task-4', reads: [{ ...counter, version: 1 }] },
      ])
      expect(new Set(readers.map(task => task.ownerId)).size).toBe(2)
      expect(readers[0]!.writes ?? []).toEqual([])
      expect(readers[1]!.writes).toEqual([receipt])
      expect(started[4]!.reads).toEqual([counter])
      expect(completed[0]!.pos).toBeLessThan(Math.min(reservedAt('task-3'), reservedAt('task-4')))
      expect(started[2]!.pos).toBeLessThan(completed[1]!.pos)
      expect(completed[2]!.pos).toBeLessThan(reservedAt('task-2'))
      expect(completed[3]!.pos).toBeLessThan(reservedAt('task-5'))
      const writes = root.flatMap((event, pos) => event.type === 'team/resource-write' ? [{ pos, data: event.data }] : [])
      expect(writes.map(event => event.data)).toMatchObject([
        { taskId: 'task-1', writes: [{ resource: counter, version: 1 }] },
        { taskId: 'task-3', writes: [{ resource: receipt, version: 1 }] },
        { taskId: 'task-2', writes: [{ resource: counter, version: 2 }] },
      ])
      const holder = completed.find(task => task.id === 'task-4')!
      expect(writes[1]!.pos).toBeLessThan(holder.pos)
      expect(holder.writes).toEqual([receipt])
      expect(completed.at(-1)!.reads).toEqual([counter])
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  it('waits for an explicit two-file request before patching and records both move endpoints', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-team-suspended-patch-'))
    try {
      const { stdout, parsed } = await runTeam(cwd, 'TEAM_SUSPENDED_PATCH', { maxActiveSubagents: 2 })
      expect(stdout).toContain('TEAM_SUSPENDED_PATCH_OK')
      expect((await readdir(cwd)).filter(name => name.endsWith('.txt'))).toEqual(['final.txt'])
      expect(await readFile(join(cwd, 'final.txt'), 'utf8')).toBe('published\n')
      const root = parsed.find(log => log[0]?.parentSession === undefined)!
      const writes = root.filter(event => event.type === 'team/resource-write').map(event => event.data)
      const resource = (path: string) => ({ kind: 'path', type: 'file', path })
      expect(writes).toMatchObject([
        { taskId: 'task-2', writes: [
          { resource: resource('free.txt'), version: 1 }, { resource: resource('held.txt'), version: 1 },
        ] },
        { taskId: 'task-2', writes: [
          { resource: resource('free.txt'), version: 2, deleted: true },
          { resource: resource('final.txt'), version: 1 }, { resource: resource('held.txt'), version: 2, deleted: true },
        ] },
      ])
      const waiting = root.findIndex(event => event.type === 'team/resource-wait')
      const released = root.findIndex((event) => {
        if (event.type !== 'team/task') return false
        const { task } = event.data as { task: TeamTaskSnapshot }
        return task.status === 'completed' && task.id === 'task-1'
      })
      expect(waiting).toBeGreaterThan(-1)
      expect(released).toBeGreaterThan(waiting)
      expect(root.findIndex(event => event.type === 'team/resource-write')).toBeGreaterThan(released)
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  it('suspends an explicit read request and lends its sole execution slot to the new producer', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-team-suspended-read-'))
    try {
      const { stdout, parsed } = await runTeam(cwd, 'TEAM_SUSPENDED_READ', { maxActiveSubagents: 1 })
      expect(stdout).toContain('TEAM_SUSPENDED_READ_OK')
      expect(await readFile(join(cwd, 'input.txt'), 'utf8')).toBe('seed = 21\n')
      expect(await readFile(join(cwd, 'output.txt'), 'utf8')).toBe('result = 42\n')

      const root = parsed.find(log => log[0]?.parentSession === undefined)!
      expect(waitEvents(root)).toMatchObject([{ sequence: 1, kind: 'schedule_review' }])
      expect(root.findLast(event => event.type === 'team/schedule')?.data).toMatchObject({
        schedule: { status: 'finished', limit: 1, running: 0 },
      })
      const tasks = root.flatMap((event, pos) => event.type === 'team/task'
        ? [{ pos, ...(event.data as { task: TeamTaskSnapshot }).task }] : [])
      const [reader, producer] = tasks.filter(task => task.status === 'dispatching')
      expect(reader).toMatchObject({ id: 'task-1', writes: [{ path: 'output.txt' }] })
      expect(reader!.reads ?? []).toEqual([])
      expect(producer).toMatchObject({ id: 'task-2', parentTaskId: reader!.id, createdBy: reader!.ownerId })
      expect(producer!.ownerId).not.toBe(reader!.ownerId)
      expect(tasks.filter(task => task.status === 'dispatching')).toHaveLength(2)
      const readerCalls = parsed.find(log => log[0]?.id === reader!.ownerId)!
        .flatMap(event => event.type === 'tool/call' ? [(event.data as { name: string }).name] : [])
      expect(readerCalls).toEqual(['team_task_get', 'team_task_create', 'team_task_update', 'read', 'write', 'team_task_get', 'team_task_update'])

      const input = { kind: 'path', type: 'file', path: 'input.txt' }
      const output = { ...input, path: 'output.txt' }
      const operations = root.flatMap((event, pos) => event.type === 'team/resource-wait' || event.type === 'team/resource-write'
        ? [{ pos, type: event.type, data: event.data }] : [])
      expect(operations).toMatchObject([
        { type: 'team/resource-wait', data: { request: { taskId: 'task-1', suspended: true, reads: [input] } } },
        { type: 'team/resource-write', data: { taskId: 'task-2', writes: [{ resource: input, version: 1 }] } },
        { type: 'team/resource-write', data: { taskId: 'task-1', writes: [{ resource: output, version: 1 }] } },
      ])
      const completed = tasks.filter(task => task.status === 'completed')
      expect(completed).toMatchObject([{ id: 'task-2' }, { id: 'task-1', ownerId: reader!.ownerId, reads: [input] }])
      const granted = tasks.find(task => task.id === 'task-1' && task.status === 'in_progress' && task.reads?.length)
      expect(granted).toMatchObject({ ownerId: reader!.ownerId, reads: [input] })
      expect(operations[0]!.pos).toBeLessThan(producer!.pos)
      expect(operations[1]!.pos).toBeLessThan(completed[0]!.pos)
      expect(completed[0]!.pos).toBeLessThan(granted!.pos)
      expect(granted!.pos).toBeLessThan(operations[2]!.pos)
      expect(operations[2]!.pos).toBeLessThan(completed[1]!.pos)
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  it('replans pending modules during execution and dispatches both before the original producer finishes', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-team-replan-'))
    try {
      await mkdir(join(cwd, 'src'))
      await writeFile(join(cwd, 'seed.js'), 'export const seed = 7\n')
      const { stdout, parsed } = await runTeam(cwd, 'TEAM_REPLAN_REPOSITORY')
      expect(stdout).toContain('TEAM_REPLAN_OK')
      expect(await readFile(join(cwd, 'src/left.js'), 'utf8')).toBe('export const left = 14\n')
      expect(await readFile(join(cwd, 'src/right.js'), 'utf8')).toBe('export const right = 8\n')
      expect(await readFile(join(cwd, 'index.js'), 'utf8')).toBe('export const sum = 22\n')
      expect(await readFile(join(cwd, 'shared.js'), 'utf8')).toBe('export const archived = 7\n')
      const files = await readdir(cwd)
      expect(files).not.toContain('obsolete.js')
      expect(files).not.toContain('legacy.js')

      const root = parsed.find(log => log[0]?.parentSession === undefined)!
      expect(waitEvents(root)).toMatchObject([
        { kind: 'milestone_completed', milestone: 'inspect' },
        { kind: 'milestone_completed', milestone: 'split' },
        { kind: 'milestone_completed', milestone: 'assemble' },
        { kind: 'schedule_review' },
      ])
      const schedules = root.flatMap((e, pos) => e.type === 'team/schedule'
        ? [{ pos, ...(e.data as { schedule: TeamSchedule }).schedule }] : [])
      const pause = schedules.find(s => s.status === 'paused')!
      const resume = schedules.find(s => s.status === 'running' && s.pos > pause.pos)!
      expect(pause.plan).toEqual(['inspect', 'legacy'])
      expect(resume.plan).toEqual(['split', 'assemble'])
      expect(schedules.at(-1)?.status).toBe('finished')
      const tasks = root.flatMap((e, pos) => e.type === 'team/task'
        ? [{ pos, ...(e.data as { task: TeamTaskSnapshot }).task }] : [])
      expect(tasks.every(t => !t.blockedBy.length)).toBe(true)
      const running = tasks.filter(task => task.status === 'in_progress')
      let lookups = 0
      for (const task of running) {
        const worker = parsed.find(log => log[0]?.id === task.ownerId)!
        const lookup = worker.some((e) => {
          if (e.type !== 'tool/call') return false
          const call = e.data as { name: string; arguments: string }
          return call.name === 'team_task_get' && (JSON.parse(call.arguments) as { task_id: string }).task_id === task.id
        })
        if (lookup) {
          lookups++
          continue
        }
        const contexts = worker.flatMap((e) => {
          if (e.type !== 'user/message') return []
          const message = e.data as { source?: { kind: string }; content: Array<{ text?: string }> }
          return message.source?.kind === 'runtime-context' ? message.content.map(block => block.text) : []
        })
        const prefix = 'Team grant '
        const delivered = contexts.join('\n').split('\n').filter(line => line.startsWith(prefix))
          .map(line => JSON.parse(line.slice(prefix.length)) as object)
        expect(delivered).toContainEqual({
          task_id: task.id, expected_revision: task.revision, reads: task.reads, writes: task.writes,
        })
      }
      if (measureHandoffs) console.log('TEAM_GRANT_METRICS ' + JSON.stringify({ grants: running.length - lookups, lookups }))
      const transition = (id: string, status: TeamTaskSnapshot['status']) => tasks.find(t => t.id === id && t.status === status)!
      const producer = transition('task-1', 'in_progress')
      for (const id of ['task-4', 'task-5']) {
        expect(transition(id, 'pending')).toMatchObject({ parentTaskId: producer.id, createdBy: producer.ownerId })
      }
      expect(tasks.filter(t => t.id === 'task-3').map(t => t.status)).toEqual(['pending', 'deleted'])
      expect(tasks.filter(t => t.pos > pause.pos && t.pos < resume.pos)).toMatchObject([
        { id: 'task-3', status: 'deleted' },
        { id: 'task-2', status: 'pending', phase: 'assemble' },
        { id: 'task-6', status: 'pending', writes: [{ path: 'src/right.js' }] },
        { id: 'task-4', status: 'pending', reads: [{ path: 'seed.js' }], writes: [{ path: 'src/left.js' }] },
        { id: 'task-2', status: 'pending', writes: [{ path: 'index.js' }] },
      ])
      const modules = ['task-4', 'task-6']
      const starts = modules.map(id => transition(id, 'in_progress').pos)
      const ends = modules.map(id => transition(id, 'completed').pos)
      expect(Math.min(...starts)).toBeGreaterThan(resume.pos)
      expect(Math.max(...starts)).toBeLessThan(Math.min(...ends))
      const consumer = transition('task-2', 'dispatching')
      expect(consumer).toMatchObject({ reads: [{ path: 'src/left.js' }, { path: 'src/right.js' }], writes: [{ path: 'index.js' }] })
      expect(consumer.pos).toBeGreaterThan(Math.max(...ends))
      expect(consumer.pos).toBeLessThan(transition('task-1', 'completed').pos)
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  it('delivers one queued escalation per Lead wait in arrival order before final review', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-team-decisions-'))
    try {
      const { stdout, parsed } = await runTeam(cwd, 'TEAM_FIFO_REPOSITORY')
      expect(stdout).toContain('TEAM_FIFO_OK')
      expect(await readFile(join(cwd, 'shared.js'), 'utf8')).toBe('export const shared = 7\n')
      const root = parsed.find(log => log[0]?.parentSession === undefined)!
      expect(waitEvents(root)).toMatchObject([
        { sequence: 1, kind: 'worker_escalation', taskId: 'task-3' },
        { sequence: 2, kind: 'worker_escalation', taskId: 'task-4' },
        { sequence: 3, kind: 'worker_escalation', taskId: 'task-2' },
        { sequence: 4, kind: 'schedule_review' },
      ])
      expect(root.filter(e => e.type === 'tool/call').map(e => (e.data as { name: string }).name)).toEqual([
        'team_task_create', 'team_task_create', 'team_task_create', 'team_task_create',
        'team_schedule_start', 'team_schedule_wait', 'team_graph', 'team_schedule_wait', 'team_schedule_wait',
        'send_message', 'team_schedule_wait', 'team_schedule_finish',
      ])
      const tasks = root.filter(e => e.type === 'team/task').map(e => (e.data as { task: TeamTaskSnapshot }).task)
      const release = tasks.findIndex(task => task.status === 'completed')
      expect(tasks[release]?.id).toBe('task-1')
      const granted = tasks.filter(task => task.reads?.some(r => r.path === 'shared.js') && task.status === 'in_progress')
      expect(granted.map(task => task.id).sort()).toEqual(['task-2', 'task-3', 'task-4'])
      expect(granted.every(task => tasks.indexOf(task) > release)).toBe(true)
      expect(tasks.filter(task => task.status === 'completed')).toHaveLength(4)
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  // Scale both production thresholds down by 1200 for a short, offline run.
  it.each(['baseline', 'review', 'proactive'])('reviews a long resource hold with %s handoff', async (strategy) => {
    const proactive = strategy === 'proactive'
    const review = strategy === 'review'
    const budgetMs = strategy === 'baseline' ? 0 : 150
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-team-hold-'))
    try {
      await mkdir(join(cwd, 'src'))
      await mkdir(join(cwd, 'inputs'))
      await writeFile(join(cwd, 'seed.js'), 'export const seed = 7\n')
      for (let i = 0; i < 4; i++) {
        await writeFile(join(cwd, 'inputs', `part-${i}.js`), `export const part = ${i + 1}\n`)
      }
      const workMs = 300
      const { stdout, parsed } = await runTeam(cwd, 'Build the shared and independent outputs', {
        hold: { budgetMs, workMs, proactive },
      })
      expect(stdout).toContain('TEAM_HOLD_OK')
      expect(await readFile(join(cwd, 'shared.js'), 'utf8')).toBe('export const shared = 7\n')
      expect(await readFile(join(cwd, 'tail.js'), 'utf8')).toBe('export const sum = 10\n')
      expect(await readFile(join(cwd, 'src/left.js'), 'utf8')).toBe('export const left = 14\n')
      expect(await readFile(join(cwd, 'src/right.js'), 'utf8')).toBe('export const right = 8\n')

      const root = parsed.find(log => log[0]?.parentSession === undefined)!
      expect(waitEvents(root)).toMatchObject([
        ...(review ? [{ kind: 'resource_hold_review', taskId: 'task-1', hold: { resource: 'path:shared.js' } }] : []),
        { kind: 'schedule_review' },
      ])
      const calls = root.filter(e => e.type === 'tool/call').map(e => (e.data as { name: string }).name)
      expect(calls).toEqual([
        'team_task_create', 'team_schedule_start', 'team_schedule_wait',
        ...(review ? ['team_graph', 'team_graph_plan', 'send_message', 'team_schedule_wait'] : []),
        'team_schedule_finish',
      ])
      const tasks = root.filter(e => e.type === 'team/task').map(e => (e.data as { task: TeamTaskSnapshot }).task)
      const ownerEnd = tasks.findIndex(task => task.id === 'task-1' && task.status === 'completed')
      expect(ownerEnd).toBeGreaterThan(0)
      const during = tasks.slice(0, ownerEnd)
      const grants = during.filter(task => task.id === 'task-1' && task.status === 'in_progress')
      expect(grants.map(task => task.writes?.map(r => r.path))).toEqual(
        review || proactive ? [['shared.js', 'tail.js'], ['tail.js']] : [['shared.js', 'tail.js']])
      const readers = during.filter(task => task.id !== 'task-1')
      expect(readers.filter(task => task.status === 'pending')).toHaveLength(2)
      expect(readers.filter(task => task.status === 'dispatching')).toHaveLength(review || proactive ? 2 : 0)
      const metrics = holdMetrics(root)
      expect(metrics.blockedReaders).toBe(proactive ? 0 : 2)
      expect(metrics.conflictingGrants).toBe(0)
      expect(metrics.deniedChanges).toBe(0)
      if (proactive) expect(metrics.blockedMs).toBe(0)
      if (measureHandoffs) {
        console.log('TEAM_HOLD_METRICS ' + JSON.stringify({ strategy, budgetMs, workMs, ...metrics }))
      }
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  it('splits a shared directory, retries a denied output and dispatches consumers from resource declarations', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-agent-team-repository-'))
    try {
      await mkdir(join(cwd, 'src'))
      await writeFile(join(cwd, 'seed.js'), 'export const seed = 7\n')
      const { stdout, parsed } = await runTeam(cwd, 'TEAM_GRAPH_REPOSITORY')
      expect(stdout).toContain('TEAM_GRAPH_OK')
      expect(await readFile(join(cwd, 'src/left.js'), 'utf8')).toBe('export const left = 14\n')
      expect(await readFile(join(cwd, 'src/right.js'), 'utf8')).toBe('export const right = 8 // verified\n')
      expect(await readFile(join(cwd, 'index.js'), 'utf8')).toBe('export const sum = 22\n')

      const root = parsed.find(log => log[0]?.parentSession === undefined)!
      expect(waitEvents(root)).toMatchObject([{ sequence: 1, kind: 'schedule_review' }])
      const tasks = root.filter(event => event.type === 'team/task').map(event => (event.data as { task: TeamTaskSnapshot }).task)
      expect(tasks.every(task => task.blockedBy.length === 0)).toBe(true)
      const firstCompletion = tasks.findIndex(task => task.status === 'completed')
      const active = tasks.slice(0, firstCompletion).filter(task => task.status === 'in_progress')
      expect(active.map(task => task.id).sort()).toEqual(['task-2', 'task-3'])
      expect(new Set(active.map(task => task.ownerId)).size).toBe(2)
      const left = active.find(task => task.id === 'task-2')!
      const right = active.find(task => task.id === 'task-3')!
      expect(left).toMatchObject({
        reads: [{ path: 'seed.js' }], writes: [{ path: 'src/left.js' }],
      })
      expect(tasks.find(task => task.id === 'task-4')).toMatchObject({
        parentTaskId: 'task-2', createdBy: left.ownerId,
      })
      const recipient = parsed.find(log => log[0]?.id === right.ownerId)
      const messages = recipient?.filter(event => event.type === 'user/message')
      expect(messages?.some((event) => {
        const { source } = event.data as { source?: { kind: string; senderSessionId?: string } }
        return source?.kind === 'agent-message' && source.senderSessionId === left.ownerId
      })).toBe(true)
      expect(root.filter(event => event.type === 'team/resource-wait')).toMatchObject([
        { data: { request: { taskId: 'task-2', reads: [], writes: [{ path: 'src/left.js' }, { path: 'src/right.js' }] } } },
      ])
      expect(tasks[firstCompletion + 1]).toMatchObject({ reads: [], writes: [{ path: 'src/left.js' }, { path: 'src/right.js' }] })
      expect(tasks.slice(firstCompletion).map(task => [task.id, task.status])).toEqual([
        ['task-3', 'completed'], ['task-2', 'in_progress'], ['task-2', 'completed'],
        ['task-1', 'dispatching'], ['task-1', 'in_progress'], ['task-1', 'completed'],
        ['task-4', 'dispatching'], ['task-4', 'in_progress'], ['task-4', 'completed'],
      ])
      expect(root.findLast(event => event.type === 'team/schedule')?.data).toMatchObject({ schedule: { status: 'finished' } })
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  it('runs two teammates, sibling messages, dependent tasks, waiting, and final aggregation', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-agent-team-headless-'))
    try {
      const { stdout, parsed } = await runTeam(cwd,
        '请先运行 workflow 检查，再使用 Agent Teams 把调研和实现拆给两个 teammate，等待完成后汇总。')
      expect(stdout).toContain('TEAM_WORKFLOW_OK')
      expect(parsed).toHaveLength(4)
      const workflowTask = [
        { type: 'text', text: 'Agent lead sent a message: ' },
        { type: 'text', text: 'TEAM_WORKFLOW_CHILD' },
      ]
      const workflowChild = parsed.find(log => log.some(record => record.type === 'user/message'
        && JSON.stringify((record.data as { content: unknown }).content) === JSON.stringify(workflowTask)))
      expect(workflowChild).toBeDefined()
      const workflowDescriptor = workflowChild!.find(record => record.type === 'subagent/descriptor')?.data as Record<string, unknown>
      expect(workflowDescriptor).toMatchObject({ mode: 'continuable', provider: 'spawn' })
      expect(workflowChild!.filter(record => record.type === 'user/message'
        && (record.data as { source: { kind: string } }).source.kind === 'agent-message').map(record => record.data))
        .toEqual([expect.objectContaining({ content: workflowTask })])
      const root = parsed.find((log) => {
        const header = log[0]
        return header?.type === 'session' && typeof header.parentSession !== 'string'
      })
      expect(root).toBeDefined()
      const eventTypes = root!.map(record => record.type)
      expect(eventTypes).not.toContain('team/member')
      const catalog = root!.filter(record => record.type === 'subagent/catalog').map(record => record.data)
      expect(catalog).toEqual(expect.arrayContaining([
        expect.objectContaining({ version: 3, childId: workflowChild![0]?.id, name: 'agent-1' }),
        expect.objectContaining({ version: 3, label: 'Own deterministic implementation.', name: 'agent-2' }),
        expect.objectContaining({ version: 3, label: 'Own deterministic research.', name: 'agent-3' }),
      ]))
      for (const entry of catalog) expect(entry).toHaveProperty('name')
      expect(eventTypes).not.toContain('subagent-name/bound')
      expect(eventTypes).not.toContain('team/message/queued')
      expect(eventTypes).not.toContain('team/message/delivered')
      const peerMessages = parsed.flatMap(log => log.filter(record => record.type === 'user/message'
        && (record.data as { source: { kind: string } }).source.kind === 'agent-message'
        && (record.data as { source: { senderSessionId: string } }).source.senderSessionId !== root![0]?.id))
      expect(peerMessages).toHaveLength(2)
      const taskEvents = root!.filter(record => record.type === 'team/task')
      expect(taskEvents.filter((record) => {
        const data = record.data as { task?: { status?: string } } | undefined
        return data?.task?.status === 'completed'
      })).toHaveLength(2)
      const toolNames = root!.filter(record => record.type === 'tool/call')
        .map(record => (record.data as { name?: string } | undefined)?.name)
      expect(toolNames).toContain('wait_agent')
      expect(toolNames).toContain('team_task_list')
      expect(toolNames).toContain('list_agents')
      expect(toolNames).toContain('workflow')
      expect(root!.find(record => record.type === 'tool-workflow/run-end')?.data)
        .toMatchObject({ stopReason: 'completed' })
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }, 105_000)
})
