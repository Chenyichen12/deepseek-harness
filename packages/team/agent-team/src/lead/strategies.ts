/** Default decisions for individual Team events. Only the Lead can apply a proposed action. */
import type { TeamLeadAction, TeamLeadEvent } from '../types.ts'

/** A synchronous decision over one detached event. No resource grant is implied. */
export interface TeamLeadStrategy<Event extends TeamLeadEvent = TeamLeadEvent> {
  /** @param event - oldest outstanding event of the chosen kind.
   * @returns advice and the relevant available tools for the Lead.
   */
  decide(event: Event): TeamLeadAction
}

/** Strategy implementations keyed by event kind with the corresponding event fields. */
export type TeamLeadStrategies = { [K in TeamLeadEvent['kind']]: TeamLeadStrategy<Extract<TeamLeadEvent, { kind: K }>> }

const inspect = ['team_graph', 'team_graph_plan', 'send_message']

/** Decision rules selected at delivery, independently of the conditions at publication. */
export const leadStrategies: TeamLeadStrategies = {
  milestone_completed: {
    decide: () => ({
      action: 'Verify milestone outputs and publish independent follow-ups together. If the plan changed, redirect or replace obsolete pending work and verify the new graph.',
      tools: ['team_task_list', 'team_task_create', 'team_task_update', 'team_graph_plan', 'team_schedule_pause', 'team_schedule_resume'],
    }),
  },
  resource_cycle: {
    decide: () => ({
      action: 'Inspect the cycle. Revise pending declarations, release a suspended assignment for replanning or ask a running owner to yield safely. Keep independent work running.',
      tools: [...inspect, 'team_task_update'],
    }),
  },
  write_hotspot: {
    decide: () => ({
      action: 'Compare narrower scopes, an integration owner and necessary serialization. Prefer the safe plan that unblocks more work.',
      tools: [...inspect, 'team_task_create'],
    }),
  },
  task_failed: {
    decide: () => ({
      action: 'Inspect the failure and remaining outputs. Reopen, split or reassign only the unfinished work.',
      tools: ['team_task_get', 'team_task_update', 'team_task_create'],
    }),
  },
  worker_escalation: {
    decide: () => ({
      action: 'Check the current conflicts. Coordinate owners, preview a safe handoff and tell blocked workers when they can retry.',
      tools: [...inspect],
    }),
  },
  resource_hold_review: {
    decide: ({ availableSlots }) => ({
      action: 'Preview partial releases with keep_running=true. ' +
        (availableSlots ? 'Compare gainedReady with available slots and handoff cost. ' : 'Prioritize retryableEdits for active workers. ') +
        'Release only stable outputs or unused reads through the owner. Notify workers to retry. Let nearly finished work complete when faster.',
      tools: [...inspect],
    }),
  },
  schedule_blocked: {
    decide: () => ({
      action: 'Inspect the blocking reason and correct missing owners, dependencies or failed tasks before waiting again.',
      tools: ['team_schedule_status', ...inspect, 'team_task_update', 'team_task_create'],
    }),
  },
  schedule_review: {
    decide: () => ({
      action: 'Verify the outputs. Publish missing work or finish with this revision when the goal is met.',
      tools: ['team_task_list', 'team_task_create', 'team_schedule_finish'],
    }),
  },
  schedule_paused: {
    decide: ({ reason }) => ({
      action: reason
        ? 'Inspect the failure and confirm board state before resuming.'
        : 'Respect the pause. Resume only when the plan calls for it.',
      tools: ['team_schedule_status', 'team_schedule_resume'],
    }),
  },
}
