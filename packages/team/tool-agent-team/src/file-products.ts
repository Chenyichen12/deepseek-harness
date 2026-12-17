/** Publish successful local file mutations after execution, including partial patches. */
import { isAbsolute, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { TeamResourceMutation } from '@deepseek-ai/dsh-agent-team'
import type { FsObservation, FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'

interface Observation {
  target: FsTarget
  kind: FsObservation['kind']
}

function writesFiles({ name, arguments: args }: ToolExecution): boolean {
  if (name === 'str_replace_editor') {
    if (!args || typeof args !== 'object' || !('command' in args)) return false
    return args.command === 'create' || args.command === 'insert' || args.command === 'str_replace'
  }
  return name === 'write' || name === 'edit' || name === 'apply_patch'
}

async function publish(ctx: Context, caller: Agent, observations: Observation[], patch: boolean) {
  const fs = ctx.get('fs')
  const directory = ctx.get('workingDirectory')
  if (!fs || !directory) return
  const root = ctx.subagents.rootOf(caller)
  const base = fs.processPath(await fs.resolve(directory.get(root.session)))
  const changes: TeamResourceMutation[] = []
  for (const { target, kind } of observations) {
    // A missing target is a deletion only for a committed patch operation.
    if (kind === 'absent' && !patch) continue
    const path = relative(base, fs.processPath(target))
    if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) continue
    changes.push({
      resource: { kind: 'path', type: 'file', path: path.split(sep).join('/') },
      ...(kind === 'absent' && { deleted: true }),
    })
  }
  if (changes.length) await ctx.agentTeams.recordWrites(caller, changes)
}

/** Tie observed changes to the tool that produced them. A reporting error cannot undo a file change.
 * @param ctx - plugin lifetime and optional local filesystem services.
 * @param enabled - current caller's Team selection.
 */
export function registerFileProducts(ctx: Context, enabled: (agent: Agent) => boolean): void {
  const observed = new WeakMap<object, Observation[]>()
  ctx.on('fs/observed', (target, { kind }, actor) => {
    if (!actor) return
    const entries = observed.get(actor) ?? []
    entries.push({ target, kind })
    observed.set(actor, entries)
  })
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const entries = observed.get(exec)
    if (!entries) return next()
    observed.delete(exec)
    if (exec.agent && !exec.host && writesFiles(exec)) {
      try {
        if (enabled(exec.agent)) await publish(ctx, exec.agent, entries, exec.name === 'apply_patch')
      } catch (error) {
        ctx.logger.warn('Team could not confirm product versions after ' + exec.name + '. Check the board and files. ' + String(error))
      }
    }
    return next()
  })
}
