/** Canonicalize host paths before comparing them to persisted Team declarations. */
import { access, normalize, targets } from './resources.ts'
import type { TeamResource, TeamResourceRead, TeamTaskSnapshot } from './types.ts'

function foldCase<T extends TeamResource>(value: T): T {
  return process.platform === 'win32' ? { ...value, path: value.path.toLowerCase() } : value
}

/** Resolve aliases without changing the spelling of paths on case-sensitive hosts.
 * @param resource - workspace-relative resource.
 * @returns a normalized, detached board resource.
 */
export function workspaceResource(resource: TeamResource): TeamResource {
  return normalize(foldCase(resource))
}

/** Normalize and deduplicate workspace declarations, preserving input selectors.
 * @param input - requested reads and writes.
 * @param current - existing grant for lists omitted from a replacement.
 * @returns canonical declarations and the path list required by the task event.
 */
export function declarationsForWorkspace(input: {
  reads?: readonly TeamResourceRead[]
  writes?: readonly TeamResource[]
}, current?: TeamTaskSnapshot): ReturnType<typeof access> & { writeScopes: string[] } {
  const previous = current && targets(current)
  const grant = access({
    reads: (input.reads ?? previous?.reads ?? []).map(foldCase),
    writes: (input.writes ?? previous?.writes ?? []).map(foldCase),
  })
  return { ...grant, writeScopes: grant.writes.map(resource => resource.path) }
}
