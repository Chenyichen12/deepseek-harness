/** Translate resolved local file operations into Team grants and committed resource versions. */
import { isAbsolute, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { TeamError, TeamId, type TeamAccessLease, type TeamResource, type TeamResourceWrite } from '@deepseek-ai/dsh-agent-team'
import type { FsAccessRequest, FsTargetKey } from '@deepseek-ai/dsh-fs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ToolContextUnavailableError, type ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'

interface Operation {
  caller: Agent
  lease?: TeamAccessLease
  deletions: boolean
  targets: Map<FsTargetKey, TeamResource>
  writes: Omit<TeamResourceWrite, 'version'>[]
}

function workspace(ctx: Context) {
  const fs = ctx.get('fs')
  const directory = ctx.get('workingDirectory')
  if (!fs || !directory) throw new ToolContextUnavailableError('Team file operations require a workspace filesystem.')
  return { fs, directory }
}

async function authorize(ctx: Context, operation: Operation, request: FsAccessRequest, scan = false) {
  const { caller } = operation
  if (operation.lease) throw new TeamError('Request every path together before starting a file operation.', 'TEAM_INVALID_ARGUMENT')
  const root = ctx.subagents.rootOf(caller)
  const { fs, directory } = workspace(ctx)
  const base = fs.processPath(await fs.resolve(directory.get(root.session), { signal: request.signal }))
  const reads: TeamResource[] = []
  const writes: TeamResource[] = []
  for (const target of request.targets) {
    const path = relative(base, target.path)
    if ((!path && target.type !== 'directory') || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) {
      throw new TeamError('Use a path inside the shared Team workspace.', 'TEAM_INVALID_WRITE_SCOPE')
    }
    const resource: TeamResource = { kind: 'path', type: target.type, path: path.split(sep).join('/') || '.' }
    if (target.mode === 'read' && target.type === 'directory') scan = true
    if (target.mode === 'read') reads.push(resource)
    else {
      writes.push(resource)
      operation.targets.set(target.target.targetKey, resource)
    }
  }
  operation.lease = await ctx.agentTeams.beginAccess(caller, { reads, writes, scan }, request.signal)
}

// Search tools invoke ripgrep directly. Resolve their search root before spawning it.
async function authorizeSearch(ctx: Context, operation: Operation, exec: ToolExecution) {
  const { signal, arguments: args } = exec
  const path = args && typeof args === 'object' && 'path' in args ? args.path : '.'
  if (typeof path !== 'string' || !path.trim()) return // The tool rejects these arguments before launch.
  const { fs, directory } = workspace(ctx)
  const cwd = await directory.ensure(operation.caller, signal)
  const target = await fs.resolve(path, { cwd, signal })
  const type = exec.name === 'grep' && (await fs.stat(target, signal))?.type === 'file' ? 'file' : 'directory'
  await authorize(ctx, operation, {
    actor: exec, signal, targets: [{ target, path: fs.processPath(target), mode: 'read', type }],
  }, true)
}

/** Bind file access to the same tool execution that emits the successful observations.
 * @param ctx - Team tool scope.
 * @param enabled - current caller's Team selection.
 */
export function registerFileAccess(ctx: Context, enabled: (agent: Agent) => boolean): void {
  const calls = new WeakMap<object, Operation>()
  ctx.on('tools/execute', async (exec, next) => {
    const caller = exec.agent
    if (!caller || exec.host || !enabled(caller)) return next()
    const operation: Operation = { caller, deletions: exec.name === 'apply_patch', writes: [], targets: new Map() }
    calls.set(exec, operation)
    let result
    try {
      if (exec.name === 'grep' || exec.name === 'glob') await authorizeSearch(ctx, operation, exec)
      result = await next()
    } finally {
      calls.delete(exec)
      await operation.lease?.finish(operation.writes)
    }
    const grant = operation.lease?.grant
    if (!grant) return result
    const update = createUserMessage({
      source: { kind: 'team-notice', teamId: TeamId(ctx.subagents.rootOf(caller).id) },
      content: [{ type: 'text', text: 'Team grant updated ' + JSON.stringify({
        task_id: grant.taskId, expected_revision: grant.revision, reads: grant.reads, writes: grant.writes,
      }) }],
    })
    return { ...result, additionalContexts: [...result.additionalContexts ?? [], update] }
  })
  ctx.on('fs/before-access', async (request) => {
    const operation = calls.get(request.actor)
    if (operation) await authorize(ctx, operation, request)
  })
  ctx.on('fs/observed', (target, observation, actor) => {
    const operation = actor && calls.get(actor)
    const resource = operation?.targets.get(target.targetKey)
    if (!operation || !resource) return
    if (observation.kind === 'present') operation.writes.push({ resource })
    else if (operation.deletions) operation.writes.push({ resource, deleted: true })
  })
}
