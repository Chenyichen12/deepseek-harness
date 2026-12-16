/** Resource grants that a running task can retain without acquiring new access. */
import { type access, contains, targets } from '../resources.ts'
import type { TeamResource, TeamTaskSnapshot } from '../types.ts'

function covers(held: TeamResource, proposed: TeamResource): boolean {
  // A file and a directory at the same path overlap, but only the directory covers descendants.
  return (held.type === 'directory' || proposed.type === 'file') && contains(held, proposed)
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
    next.reads.every(read => granted.reads.some(held => held.version === read.version && covers(held, read)))
}
