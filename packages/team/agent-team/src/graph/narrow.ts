/** Resource grants that a running task can retain without acquiring new access. */
import { type access, contains, resourceId, targets } from '../resources.ts'
import type { TeamResource, TeamResourceRead, TeamTaskSnapshot } from '../types.ts'

/** Test whether a grant authorizes the whole requested scope.
 * @param held - currently owned declaration.
 * @param proposed - requested declaration.
 * @returns whether the grant covers the request, including its descendants.
 */
export function covers(held: TeamResource, proposed: TeamResource): boolean {
  // A file and a directory at the same path overlap, but only the directory covers descendants.
  return (held.type === 'directory' || proposed.type === 'file') && contains(held, proposed)
}

/** Pinned reads name a particular product. A directory and each child have their own versions.
 * @param previous - granted input.
 * @param next - proposed input.
 * @returns whether the same selection is already granted.
 */
export function sameInput(previous: TeamResourceRead, next: TeamResourceRead): boolean {
  if (previous.producer !== next.producer || previous.version !== next.version) return false
  if (previous.producer !== undefined || typeof previous.version === 'number') {
    return previous.type === next.type && resourceId(previous) === resourceId(next)
  }
  return covers(previous, next)
}

/**
 * Check a proposed partial release against the current grants, excluding denied requests.
 * @param task - running task whose access is already granted.
 * @param next - normalized replacement declarations.
 * @returns whether each retained scope keeps its access mode and read version.
 */
export function retainsOnlyGrantedAccess(task: TeamTaskSnapshot, next: ReturnType<typeof access>): boolean {
  const granted = targets(task)
  return next.writes.every(write => granted.writes.some(held => covers(held, write))) &&
    next.reads.every(read => granted.reads.some(held => sameInput(held, read)))
}
