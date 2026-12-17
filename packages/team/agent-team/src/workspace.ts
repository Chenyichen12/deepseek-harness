/** Canonicalize host paths before comparing them to persisted Team declarations. */
import { access, normalize } from './resources.ts'
import type { TeamResource } from './types.ts'

/** Resolve aliases without changing the spelling of paths on case-sensitive hosts.
 * @param resource - workspace-relative resource.
 * @returns a normalized, detached board resource.
 */
export function workspaceResource(resource: TeamResource): TeamResource {
  const value = normalize(resource)
  if (process.platform === 'win32') value.path = value.path.toLowerCase()
  return value
}

/** Normalize and deduplicate workspace declarations, preserving input selectors.
 * @param input - requested reads and writes.
 * @returns detached canonical declarations.
 */
export function declarationsForWorkspace(input: Parameters<typeof access>[0]): ReturnType<typeof access> {
  if (process.platform !== 'win32') return access(input)
  const fold = <T extends TeamResource>(value: T) => ({ ...value, path: value.path.toLowerCase() })
  return access({
    ...input,
    ...(input.reads && { reads: input.reads.map(fold) }),
    ...(input.writes && { writes: input.writes.map(fold) }),
    ...(input.writeScopes && { writeScopes: input.writeScopes.map(path => path.toLowerCase()) }),
  })
}
