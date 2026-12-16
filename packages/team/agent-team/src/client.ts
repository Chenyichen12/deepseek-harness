/** Client-safe Agent Teams task views plus the `agentTeam` projection vocabulary. */

export type {
  TeamMemberPhase,
  TeamProjection,
  TeamTaskId,
  TeamTaskStatus,
  TeamTaskView,
} from './types.ts'

/**
 * Resolve a task's phase against a named milestone with optional acceptance criteria.
 * @param plan - ordered milestone descriptions.
 * @param phase - full description or unique name preceding a colon.
 * @returns the matching plan entry, or undefined for unknown or ambiguous names.
 */
export function milestoneFor(plan: readonly string[] | undefined, phase: string | undefined): string | undefined {
  if (!phase || !plan) return
  if (plan.includes(phase)) return phase
  const matches = plan.filter(entry => entry.split(/[:：]/u, 1)[0]?.trim() === phase)
  return matches.length === 1 ? matches[0] : undefined
}
