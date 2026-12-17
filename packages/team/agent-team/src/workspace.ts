/** Canonicalize host paths before comparing them to persisted Team declarations. */
import { access, normalize } from './resources.ts'
import type { TeamResource, TeamResourceRead } from './types.ts'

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
 * @returns detached canonical declarations.
 */
export function declarationsForWorkspace(input: {
  reads?: readonly TeamResourceRead[]
  writes?: readonly TeamResource[]
}): ReturnType<typeof access> {
  return access({ reads: (input.reads ?? []).map(foldCase), writes: (input.writes ?? []).map(foldCase) })
}
