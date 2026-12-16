/** Conditions for publishing decisions. They never issue instructions or change task ownership. */
import type { TeamLeadSignal, TeamTaskStatus } from '../types.ts'
import { defaultHoldTrigger, type TeamHoldTrigger } from '../graph/holds.ts'

/** Event-specific evidence available before the queue assigns a sequence. */
export type TeamLeadTriggerFacts<K extends TeamLeadSignal['kind']> = Omit<Extract<TeamLeadSignal, { kind: K }>, 'kind'>

/** A synchronous predicate over one candidate at a committed board revision. */
export interface TeamLeadTrigger<T> {
  /** @param facts - current evidence without a delivery sequence.
   * @returns whether the condition is active.
   */
  matches(facts: Readonly<T>): boolean
}

/** Independent trigger policies. Mandatory scheduler transitions follow the scheduler state machine. */
export interface TeamLeadTriggers {
  milestone_completed: TeamLeadTrigger<TeamLeadTriggerFacts<'milestone_completed'> & { statuses: TeamTaskStatus[] }>
  write_hotspot: TeamLeadTrigger<TeamLeadTriggerFacts<'write_hotspot'> & { threshold: number }>
  task_failed: TeamLeadTrigger<TeamLeadTriggerFacts<'task_failed'> & { status: TeamTaskStatus }>
  resource_cycle: TeamLeadTrigger<TeamLeadTriggerFacts<'resource_cycle'> & { active: boolean }>
  worker_escalation: TeamLeadTrigger<TeamLeadTriggerFacts<'worker_escalation'>>
  resource_hold_review: TeamHoldTrigger
}

/** Each condition re-arms after the underlying demand or task state clears. */
export const leadTriggers: TeamLeadTriggers = {
  milestone_completed: { matches: ({ statuses }) => statuses.length > 0 && statuses.every(status => status === 'completed') },
  write_hotspot: { matches: ({ writers, threshold }) => writers.length >= threshold },
  task_failed: { matches: ({ status }) => status === 'failed' },
  resource_cycle: { matches: ({ taskIds }) => taskIds.length > 0 },
  worker_escalation: { matches: ({ conflicts }) => conflicts.length > 0 },
  resource_hold_review: defaultHoldTrigger,
}
