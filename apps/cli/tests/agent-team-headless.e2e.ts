import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { describe, expect, it } from 'vitest'
import { resolveExampleLaunch } from '@deepseek-ai/dsh-loader-smoke'
import type { TeamTaskSnapshot } from '@deepseek-ai/dsh-agent-team'

const dshBinScript = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const fixturePlugin = new URL('./profiles/headless/tests/fixtures/team-llm.mjs', import.meta.url).href

function records(content: string): Record<string, unknown>[] {
  return content.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}

async function runTeam(cwd: string, prompt: string) {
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
    '- id: session-persistence-jsonl',
    '  config:',
    `    root: ${JSON.stringify(sessions)}`,
    '    compression: none',
    '- insert:',
    '    - id: team-fixture-llm',
    `      name: ${JSON.stringify(fixturePlugin)}`,
    '',
  ].join('\n'))
  const launch = resolveExampleLaunch({
    srcBin: dshBinScript,
    configArgs: ['--profile', 'headless', '--approval-policy', 'never', prompt],
    sourceImport: 'tsx/esm',
    tsconfigPath,
    env: {
      DSH_HOME: home,
      DSH_AGENTS_HOME: join(cwd, '.agents'),
      DSH_TELEMETRY_DISABLED: '1',
      DEEPSEEK_API_KEY: '',
      NODE_OPTIONS: [
        process.env.NODE_OPTIONS,
        '--disable-warning=ExperimentalWarning',
        '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
      ].filter(Boolean).join(' '),
    },
  })
  const result = await execa(launch.command, launch.args, {
    cwd,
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

describe('dsh run with Agent Teams enabled', () => {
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
