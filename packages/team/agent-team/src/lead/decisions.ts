/** Detect changes to one Team and publish independently actionable decisions in observation order. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { diagnose } from '../diagnostics.ts'
import { DependencyIndex } from '../graph/dependencies.ts'
import { ResourceHoldTracker, type ResourceReviewPolicy } from '../graph/holds.ts'
import type { TeamState } from '../projection.ts'
import { milestoneFor } from '../task-view.ts'
import { TeamId } from '../types.ts'
import type { TeamLeadSignal, TeamResourceId, TeamResourceWait, TeamSchedule, TeamTaskId, TeamTaskStatus } from '../types.ts'
import type { TeamLeadPolicies } from './policies.ts'
import { LeadEventQueue, type LeadDecision } from './queue.ts'

/** The board publishes an escalation after negotiation or the first observation of a wait cycle. */
export type WorkerSignal = Extract<TeamLeadSignal, { kind: 'resource_cycle' }>
  | (Extract<TeamLeadSignal, { kind: 'worker_escalation' }> & { wait: TeamResourceWait })

function holdKey(task: TeamTaskId, resource: TeamResourceId) {
  return 'hold:' + JSON.stringify([task, resource])
}

function cycleKey(taskIds: string[]) {
  return 'cycle:' + JSON.stringify(taskIds)
}

/** Keep the conditions separate from the queue so a delivered condition cannot fire again until it clears. */
export class LeadDecisions {
  /** Pending events for this root in publication order. */
  readonly queue: LeadEventQueue
  /** Live observations shared with read-only graph queries. */
  readonly reviews: ResourceHoldTracker
  private conditions = new Set<string>()
  private readonly escalations = new Map<TeamTaskId, { wait: TeamResourceWait; blockers: string }>()
  private transition?: TeamSchedule['status']
  private observed?: TeamState
  private reviewed?: number

  /** @param ctx - Team service scope.
   * @param root - owner of the live event stream.
   * @param policies - decision and trigger registrations.
   * @param threshold - configured number of writers.
   * @param reviewPolicy - configured wait thresholds.
   * @param notify - release a waiting consumer after publication.
   */
  constructor(private readonly ctx: Context, private readonly root: Agent, private readonly policies: TeamLeadPolicies,
    private readonly threshold: number, private readonly reviewPolicy: ResourceReviewPolicy, private readonly notify: () => void) {
    this.queue = new LeadEventQueue(policies)
    this.reviews = new ResourceHoldTracker(reviewPolicy)
  }

  private publish(key: string, signal: TeamLeadSignal, refresh = false) {
    const sequence = this.queue.publish(key, signal, refresh)
    if (sequence === undefined) return false
    this.ctx.logger.info('team/lead-event ' + JSON.stringify({ teamId: this.root.id, sequence, kind: signal.kind }))
    this.notify()
    return true
  }

  /** Publish a decision originating from a committed request.
   * @param signal - peer negotiation failure or deadlock.
   * @param manual - whether a manual board needs an inbox prompt to start consuming events.
   */
  worker(signal: WorkerSignal, manual: boolean): void {
    const prompt = manual && !this.queue.ready
    if (signal.kind === 'worker_escalation') {
      const { wait, ...event } = signal
      if (!this.policies.evaluate(event.kind, rule => rule.matches(structuredClone(event)))) return
      const previous = this.escalations.get(event.taskId)
      const blockers = JSON.stringify(event.conflicts)
      const repeat = previous?.wait === wait && previous.blockers === blockers
      this.escalations.set(event.taskId, { wait, blockers })
      if (!this.publish('request:' + event.taskId, event, repeat)) return
      this.ctx.logger.info('team/escalation ' + JSON.stringify({ teamId: this.root.id, taskId: event.taskId, blockers: event.conflicts }))
    } else {
      if (!this.policies.evaluate(signal.kind, rule => rule.matches({ taskIds: [...signal.taskIds], active: true }))) return
      const key = cycleKey(signal.taskIds)
      this.conditions.add(key)
      if (!this.publish(key, signal)) return
    }
    if (prompt) {
      // Only the wait tool delivers the decision. A manual board has no waiting scheduler.
      this.root.steer(createUserMessage({ source: { kind: 'team-notice', teamId: TeamId(this.root.id) }, content: [{
        type: 'text', text: 'A Team event needs a decision. Call team_schedule_wait alone to receive it.',
      }] }))
    }
  }

  /** Reconcile advisory conditions after a board commit or a review deadline.
   * @param state - committed board with its current schedule.
   * @param graph - index for that board.
   * @param availableSlots - free reservations including reusable workers.
   * @returns delay to the next timed review, if one is needed.
   */
  observe(state: TeamState, graph: DependencyIndex, availableSlots: number): number | undefined {
    const current = new Set<string>()
    const added: string[] = []
    const record = (key: string, signal: TeamLeadSignal) => {
      current.add(key)
      if (this.publish(key, signal, this.conditions.has(key))) added.push(key)
    }
    const plan = state.schedule?.plan
    const milestones = new Map<string, TeamTaskStatus[]>(plan?.map(name => [name, []]))
    if (milestones.size) {
      for (const task of state.tasks) {
        if (task.status === 'deleted') continue
        const name = milestoneFor(plan, task.phase)
        if (name) milestones.get(name)?.push(task.status)
      }
    }
    for (const [milestone, statuses] of milestones) {
      if (this.policies.evaluate('milestone_completed', rule => rule.matches({ milestone, statuses: [...statuses] }))) {
        record('milestone:' + milestone, { kind: 'milestone_completed', milestone })
      }
    }
    const cycles = graph.cycles()
    for (const taskIds of cycles) {
      const active = taskIds.some(id => graph.task(id).status === 'in_progress')
      if (this.policies.evaluate('resource_cycle', rule => rule.matches({ taskIds: [...taskIds], active }))) {
        record(cycleKey(taskIds), { kind: 'resource_cycle', taskIds })
      }
    }
    const { hotspots } = diagnose(state, availableSlots, 2, graph)
    for (const { resource, writers } of hotspots) {
      if (this.policies.evaluate('write_hotspot', rule => rule.matches({ resource, writers: [...writers], threshold: this.threshold }))) {
        record('writers:' + resource, { kind: 'write_hotspot', resource, writers })
      }
    }
    for (const { id, status } of state.tasks) {
      if (this.policies.evaluate('task_failed', rule => rule.matches({ taskId: id, status }))) {
        record('failed:' + id, { kind: 'task_failed', taskId: id })
      }
    }
    const { due, delay } = this.reviews.update(graph, Math.floor(performance.now()), {
      cycles, availableSlots, pending: (task, resource) => this.queue.has(holdKey(task, resource)),
      trigger: { delay: facts => this.policies.evaluate('resource_hold_review', rule => rule.delay({ ...facts, hold: { ...facts.hold } })) },
    })
    const published = due.filter(({ task, hold }) => {
      const key = holdKey(task, hold.resource)
      current.add(key)
      return this.publish(key, {
        kind: 'resource_hold_review', taskId: task, hold, availableSlots, unlocks: graph.unlocks(task).length, ...this.reviewPolicy,
      })
    })
    for (const key of this.conditions) {
      if (!current.has(key)) this.queue.withdraw(key)
    }
    this.conditions = current
    this.withdrawResolved(graph, state)
    this.observed = state
    if (published.length) this.ctx.logger.info('team/resource-review ' + JSON.stringify({
      teamId: state.id, availableSlots, ...this.reviewPolicy, due: published,
    }))
    if (added.length) this.ctx.logger.info('team/pressure ' + JSON.stringify({ teamId: state.id, conditions: added }))
    return delay
  }

  private withdrawResolved(graph: DependencyIndex, state: TeamState, manual = false) {
    const cycles = manual && new Set(graph.cycles().map(cycleKey))
    if (this.escalations.size) {
      const waits = new Set(state.waits)
      for (const [id, { wait }] of this.escalations) {
        if (!waits.has(wait) || !graph.blockerCount(id)) this.escalations.delete(id)
      }
    }
    this.queue.withdrawResolved((event) => {
      if (event.kind === 'worker_escalation') {
        const escalation = this.escalations.get(event.taskId)
        if (!escalation) return true
        const task = graph.task(event.taskId)
        event.conflicts = graph.conflicts(task, { ...task, ...escalation.wait })
        return !this.policies.evaluate(event.kind, rule => rule.matches(structuredClone(event)))
      }
      if (event.kind === 'resource_cycle' && cycles) return !cycles.has(cycleKey(event.taskIds))
      return false
    })
  }

  /** Detect board changes between publication and delivery.
   * @param state - current board.
   * @returns whether a queued decision might predate the latest committed change.
   */
  needsRefresh(state: TeamState): boolean {
    return this.queue.ready && (state.tasks !== this.observed?.tasks || state.waits !== this.observed.waits ||
      state.schedule?.plan !== this.observed.schedule?.plan)
  }

  /** Publish lifecycle changes once, after their schedule record has flushed.
   * @param status - current dispatch state.
   * @param reason - failure or blocking detail, when applicable.
   * @param revision - acceptance revision after the latest schedule flush.
   */
  report(status: TeamSchedule['status'], reason?: string, revision?: number): void {
    const staleReview = status === 'review' && this.reviewed !== undefined && this.reviewed !== revision
    if (status === this.transition && !staleReview) return
    this.transition = status
    delete this.reviewed
    this.queue.withdraw('schedule')
    if (status === 'review') this.publish('schedule', { kind: 'schedule_review' })
    if (status === 'blocked') this.publish('schedule', { kind: 'schedule_blocked', reason: reason ?? 'No runnable work' })
    if (status === 'paused') this.publish('schedule', { kind: 'schedule_paused', ...(reason && { reason }) })
  }

  /** Deliver one live decision after rechecking the scheduler state.
   * @param schedule - latest effective schedule.
   * @param manual - board state when dispatch is inactive.
   * @returns the next decision, skipping a terminal status invalidated by new work.
   */
  take(schedule: Pick<TeamSchedule, 'status' | 'revision'>, manual?: TeamState): LeadDecision | undefined {
    if (manual?.waits) this.withdrawResolved(new DependencyIndex(manual.tasks, manual.waits, manual.products), manual, true)
    if (schedule.status === 'running' && this.transition !== 'running') this.report('running')
    const decision = this.queue.take()
    if (decision?.event.kind === 'schedule_review') this.reviewed = schedule.revision
    return decision
  }

  /** Check final acceptance against the last delivered review.
   * @param revision - revision presented for acceptance.
   * @returns whether the Lead has reached the final review in order.
   */
  canFinish(revision: number): boolean {
    return this.reviewed === revision && !this.queue.ready
  }

  /** Invalidate outstanding observations when a run stops. */
  reset(): void {
    this.queue.clear()
    this.conditions.clear()
    this.escalations.clear()
    delete this.observed
    this.reviews.reset()
    delete this.transition
    delete this.reviewed
  }
}
