/** Compare Lead decision evidence across the inbox and FIFO dispatch protocols. */
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

function summarize(lead: object[], worker: object[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-team-metrics-'))
  try {
    const scriptDir = join(root, 'scripts', 'team-scheduling')
    const script = join(scriptDir, 'metrics.mjs')
    mkdirSync(scriptDir, { recursive: true })
    copyFileSync(new URL('./metrics.mjs', import.meta.url), script)
    const run = join(root, '.artifacts', 'team-benchmark', 'sample')
    const sessions = join(run, 'sessions')
    mkdirSync(sessions, { recursive: true })
    writeFileSync(join(run, 'manifest.json'), JSON.stringify({ mode: 'live', cwd: root }))
    writeFileSync(join(run, 'runtime.json'), JSON.stringify({ elapsedMs: 100 }))
    function writeSession(id: string, events: object[], parentSession?: string) {
      const dir = join(sessions, id)
      mkdirSync(dir)
      const records = [{ id, parentSession, createdAt: 0 }, ...events.map((event, time) => ({ time, ...event }))]
      writeFileSync(join(dir, 'session.jsonl'), records.map(record => JSON.stringify(record)).join('\n') + '\n')
    }
    writeSession('lead', lead)
    if (worker.length) writeSession('worker', worker, 'lead')
    execFileSync(process.execPath, [script, 'sample'], { cwd: root, windowsHide: true })
    return JSON.parse(readFileSync(join(run, 'metrics.json'), 'utf8')) as object
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

function call(callId: string, name: string) {
  return { type: 'tool/call', data: { callId, name, arguments: '{}' } }
}

function result(toolCallId: string, text: string, isError = false) {
  return { type: 'tool/result', data: { message: { toolCallId, isError, content: [{ type: 'text', text }] } } }
}

const hotspot = JSON.stringify({
  status: 'running', revision: 4, inputPending: false,
  event: { sequence: 1, kind: 'write_hotspot', resource: 'path:src', writers: ['task-1', 'task-2'] },
})
const notice = {
  type: 'user/message', data: { source: { kind: 'team-notice' }, content: [{ type: 'text', text: 'Write hotspots: path:src' }] },
}

it('counts historical notices and FIFO decisions once per delivery to the Lead', () => {
  const metrics = summarize([
    notice,
    { type: 'user/message', data: { ...notice.data, source: { kind: 'user' } } },
    call('a', 'team_schedule_wait'), result('a', hotspot),
    call('b', 'team_schedule_wait'), result('b', hotspot, true),
    call('c', 'team_schedule_status'), result('c', hotspot),
    call('d', 'team_schedule_wait'), result('d', 'write_hotspot'),
    result('unmatched', hotspot),
  ], [notice, call('e', 'team_schedule_wait'), result('e', hotspot)])
  expect(metrics).toMatchObject({ decisionWaits: 3, hotspotNotices: 2 })
})

it('distinguishes a check after a decision from polling after an empty wait', () => {
  const completed = JSON.stringify({
    status: 'running', revision: 4, inputPending: false, event: { kind: 'milestone_completed', sequence: 1, milestone: 'hotspot' },
  })
  const metrics = summarize([
    { type: 'team/schedule', data: { schedule: { status: 'running' } } },
    call('a', 'team_schedule_status'),
    call('b', 'team_schedule_wait'), result('b', completed),
    call('c', 'team_schedule_status'),
    call('d', 'team_schedule_wait'), result('d', JSON.stringify({ status: 'running', revision: 4, inputPending: true })),
    call('e', 'team_schedule_status'),
  ])
  expect(metrics).toMatchObject({ hotspotNotices: 0, checks: 3, repeatedChecks: 1, repeatedRunningChecks: 1 })
})
