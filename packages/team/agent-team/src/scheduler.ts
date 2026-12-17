/** Per-root dispatch over the shared Team transaction queue. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import { LeadDecisions, type WorkerSignal } from './lead/decisions.ts'
import type { TeamLeadPolicies } from './lead/policies.ts'
import { TeamError } from './error.ts'
import type { TeamJournal } from './journal.ts'
import { access, holds } from './resources.ts'
import { diagnose } from './diagnostics.ts'
import { DependencyIndex } from './graph/dependencies.ts'
import { planDispatch } from './graph/dispatch.ts'
import type { ResourceHoldTracker, ResourceReviewPolicy } from './graph/holds.ts'
import type { TeamDiagnostics, TeamSchedule, TeamScheduleWaitResult, TeamTaskGrant, TeamTaskId, TeamTaskSnapshot } from './types.ts'

type DispatchStatus = TeamSchedule & TeamDiagnostics & { writeHotspotThreshold: number }

/** One live root's dispatch loop. No activation handles are restored from checkpoints. */
export class TeamScheduler {
  /** Grant ages and current waiters for live graph queries. */
  readonly reviews: ResourceHoldTracker
  private reviewTimer?: ReturnType<typeof setTimeout>
  private readonly decisions: LeadDecisions
  private waiter?: () => void
  private admission?: 'running' | 'paused' | 'finished'
  private dirty = false
  private driving?: Promise<void>
  private readonly workers = new Map<SessionId, TeamTaskSnapshot>()
  /** Idle workers can exit during the reservation flush, before any message is sent. */
  private readonly unsent = new Set<SessionId>()
  private readonly starting = new Set<SessionId>()
  private readonly age = new Map<TeamTaskId, number>()
  private readonly lifetime = new AbortController()

  /**
   * @param ctx - service scope.
   * @param root - exact live Lead.
   * @param journal - shared transaction owner.
   * @param provider - local child provider.
   * @param threshold - writer bypass limit.
   * @param writeHotspotThreshold - minimum distinct writers for Lead intervention.
   * @param reviewPolicy - wait times required for timed intervention.
   * @param policies - per-service trigger and strategy registrations.
   */
  constructor(private readonly ctx: Context, private readonly root: Agent, private readonly journal: TeamJournal,
    private readonly provider: string, private readonly threshold: number, private readonly writeHotspotThreshold: number,
    reviewPolicy: ResourceReviewPolicy, policies: TeamLeadPolicies) {
    this.decisions = new LeadDecisions(ctx, root, policies, writeHotspotThreshold, reviewPolicy, () => { this.waiter?.() })
    this.reviews = this.decisions.reviews
  }

  private get active() {
    return this.admission === 'running'
  }

  /** Pull one decision. Direct input interrupts the call without consuming the queue.
   * @param signal - cancellation from the Lead tool.
   * @returns one event with its strategy or the current interruption state.
   */
  async wait(signal: AbortSignal): Promise<TeamScheduleWaitResult> {
    const cancellation = AbortSignal.any([signal, this.lifetime.signal])
    cancellation.throwIfAborted()
    if (this.waiter) throw new TeamError('Only one Lead wait can be active. Call team_schedule_wait alone.', 'TEAM_WAIT_IN_PROGRESS')
    const wake = () => { this.waiter?.() }
    const offInbox = this.ctx.on('agent/inbox/inserted', ({ agent }) => {
      if (agent === this.root && agent.inbox.nextStep.length) wake()
    })
    cancellation.addEventListener('abort', wake, { once: true })
    try {
      // A condition can clear between publication and the next transaction. Re-arm only on a signal.
      for (;;) {
        cancellation.throwIfAborted()
        const { promise, resolve } = Promise.withResolvers<void>()
        this.waiter = resolve
        if (this.active && !this.decisions.queue.ready && !this.root.inbox.nextStep.length) await promise
        cancellation.throwIfAborted()
        const result = await this.journal.transact<TeamScheduleWaitResult | undefined>(this.root.id, () => {
          cancellation.throwIfAborted()
          return Promise.resolve(this.deliver())
        })
        if (result) return result
      }
    } finally {
      offInbox()
      cancellation.removeEventListener('abort', wake)
      delete this.waiter
    }
  }

  private deliver(): TeamScheduleWaitResult | undefined {
    const state = this.journal.state(this.root)
    const { status, revision } = this.scheduleState(state.schedule)
    if (this.root.inbox.nextStep.length) return { status, revision, inputPending: true }
    if (this.active && this.decisions.needsRefresh(state)) {
      const graph = new DependencyIndex(state.tasks, state.waits, state.products)
      this.advise(graph, this.capacity(state.tasks).slots, status, state.schedule?.reason)
    }
    const decision = this.decisions.take({ status, revision }, this.active ? undefined : state)
    if (decision) return { status, revision, inputPending: false, ...decision }
    if (!this.active) throw new TeamError('No pending event. Start or resume dispatch before waiting.', 'TEAM_TASK_BLOCKED')
  }

  /** Route committed worker evidence to the Lead's queue.
   * @param signal - a peer escalation or a newly detected worker cycle.
   */
  worker(signal: WorkerSignal): void {
    const status = this.journal.state(this.root).schedule?.status
    const manual = !this.active && !this.waiter && (status === undefined || status === 'finished')
    this.decisions.worker(signal, manual)
  }

  private resetDecisions() {
    clearTimeout(this.reviewTimer)
    delete this.reviewTimer
    this.decisions.reset()
  }

  /** Stop new reservations synchronously when Team mode is disabled.
   * @param reason - optional suspension reason.
   */
  pause(reason?: string): void {
    this.admission = 'paused'
    this.resetDecisions()
    this.decisions.report('paused', reason)
  }

  /** Stop dispatch when the root or plugin goes away. */
  dispose(): void {
    this.admission = 'paused'
    this.resetDecisions()
    this.lifetime.abort()
  }

  private scheduleState(current?: TeamSchedule): Pick<TeamSchedule, 'status' | 'revision'> {
    const status = this.active && current ? current.status : this.admission ?? (current?.status === 'finished' ? 'finished' : 'paused')
    return { status, revision: current?.revision ?? 0 }
  }

  private capacity(tasks: readonly TeamTaskSnapshot[]) {
    const holders = tasks.filter(holds)
    const { running, limit } = this.ctx.subagents.capacityOf(this.root)
    const busy = new Set(holders.map(task => task.ownerId))
    const idle = [...this.workers.keys()].filter(id => !this.starting.has(id) && !busy.has(id) && this.ctx.agents.get(id)?.status === 'idle')
    const admitting = [...this.starting].filter(id => !this.ctx.agents.get(id)).length
    return { holders, idle, slots: idle.length + Math.max(0, limit - running - admitting) }
  }

  /** Report actual tree occupancy, including non-Team children.
   * @returns live schedule state.
   */
  status(): DispatchStatus {
    const state = this.journal.state(this.root)
    const current = state.schedule
    const capacity = this.ctx.subagents.capacityOf(this.root)
    const admitting = [...this.starting].filter(id => !this.ctx.agents.get(id)).length
    const diagnostics = diagnose(state, Math.max(0, capacity.limit - capacity.running - admitting), this.writeHotspotThreshold)
    return { ...current, ...capacity, ...diagnostics, writeHotspotThreshold: this.writeHotspotThreshold, ...this.scheduleState(current) }
  }

  private async report(status: TeamSchedule['status'], reason?: string, objective?: string, milestones?: string[]) {
    const root = this.root
    const state = this.journal.state(root)
    const { running, limit } = this.ctx.subagents.capacityOf(root)
    const old = state.schedule
    const goal = objective ?? (old?.status === 'finished' && status === 'running' ? undefined : old?.goal)
    const plan = milestones ?? (old?.status === 'finished' && status === 'running' ? undefined : old?.plan)
    const writeHotspotThreshold = this.writeHotspotThreshold
    if (old?.writeHotspotThreshold === writeHotspotThreshold && old.goal === goal && old.status === status && plan === old.plan &&
      old.running === running && old.limit === limit && old.reason === reason) return
    const schedule = {
      writeHotspotThreshold, ...(goal && { goal }), ...(plan && { plan }), status, running, limit,
      revision: (old?.revision ?? 0) + 1, ...(reason && { reason }),
    }
    root.session.append('team/schedule', { teamId: state.id, schedule })
    try {
      if (!await this.ctx.sessions.flush(root.session)) throw new Error('No session durability listener participated')
    } catch (cause) {
      throw new TeamError('Schedule persistence unconfirmed. Inspect the board.', 'TEAM_SCHEDULE_UNCONFIRMED', { cause })
    }
    this.ctx.logger.info('team/schedule ' + JSON.stringify({ teamId: state.id, status, running, limit, revision: schedule.revision }))
  }

  /** Change dispatch admission without cancelling assigned work.
   * @param action - Lead operation.
   * @param revision - review revision required for final acceptance.
   * @param goal - objective and acceptance criteria supplied at start.
   * @param plan - milestones on start or resume, omitted to retain an existing run's plan.
   * @returns current schedule.
   */
  async control(action: 'start' | 'resume' | 'pause' | 'finish', revision?: number, goal?: string, plan?: string[]): Promise<DispatchStatus> {
    const milestones = plan?.map(entry => entry.trim())
    if (milestones && ((action !== 'start' && action !== 'resume') || milestones.some(entry => !entry || entry.length > 200) ||
      new Set(milestones).size !== milestones.length)) {
      throw new TeamError('Use unique milestones (1-200 characters) only on start or resume', 'TEAM_INVALID_ARGUMENT')
    }
    if (goal !== undefined && (action !== 'start' || !goal.trim())) {
      throw new TeamError('Provide a nonempty goal only when starting dispatch', 'TEAM_INVALID_ARGUMENT')
    }
    await this.journal.transact(this.root.id, async () => {
      const state = this.journal.state(this.root)
      if (!state.enabled) throw new TeamError('Enable Agent Teams first', 'TEAM_DISABLED')
      if (action === 'finish') {
        if (!this.active || state.schedule?.status !== 'review' || revision !== state.schedule.revision ||
          !this.decisions.canFinish(revision) || this.workers.size || this.starting.size ||
          state.tasks.some(t => t.status !== 'completed' && t.status !== 'deleted')) {
          throw new TeamError('Wait for schedule_review and verify the latest board before finishing', 'TEAM_TASK_BLOCKED')
        }
      }
      const next = action === 'finish' ? 'finished' : action === 'pause' ? 'paused' : 'running'
      if (next === 'running' && !this.ctx.subagents.getProvider(this.provider)?.continuable) {
        throw new TeamError('Configure a continuable schedulerProvider: ' + this.provider, 'TEAM_INVALID_CONFIG')
      }
      if (next !== 'running') this.admission = 'paused'
      try {
        await this.report(next, undefined, goal?.trim(), milestones)
      } catch (error) {
        this.pause(String(error))
        throw error
      }
      if (this.lifetime.signal.aborted || !this.journal.state(this.root).enabled) return
      this.admission = next
      if (next === 'finished') {
        this.resetDecisions()
        this.waiter?.()
      } else if (next === 'paused') {
        this.pause()
      } else {
        this.decisions.report('running')
      }
    })
    this.wake()
    return this.status()
  }

  /** Coalesce concurrent board and capacity changes. */
  wake(): void {
    if (!this.active) return
    this.dirty = true
    if (this.driving) return
    this.driving = this.drive().catch((error: unknown) => this.suspend(error)).finally(() => {
      delete this.driving
      if (this.dirty && this.active) this.wake()
    })
  }

  private async suspend(error: unknown) {
    this.pause(String(error))
    this.ctx.logger.warn('Team dispatch paused: ' + String(error))
    if (!this.lifetime.signal.aborted) {
      await this.journal.transact(this.root.id, () => this.report('paused', String(error)))
        .catch((failure: unknown) => { this.ctx.logger.warn('Team status save failed: ' + String(failure)) })
    }
  }

  private advise(graph: DependencyIndex, availableSlots: number, status: TeamSchedule['status'], reason?: string) {
    if (!this.active) return
    const state = this.journal.state(this.root)
    const delay = this.decisions.observe(state, graph, availableSlots)
    this.decisions.report(status, reason, state.schedule?.revision)
    clearTimeout(this.reviewTimer)
    delete this.reviewTimer
    if (delay !== undefined) {
      // The deadline requests a fresh transaction so a released grant cannot trigger a stale review.
      this.reviewTimer = setTimeout(() => { this.wake() }, Math.min(delay, 2_147_483_647))
      this.reviewTimer.unref()
    }
  }

  private async drive() {
    const root = this.root
    while (this.active && this.dirty) {
      this.dirty = false
      const reservations = await this.journal.transact(root.id, async () => {
        const state = this.journal.state(root)
        if (!this.active || !state.enabled) return
        const { holders, idle, slots } = this.capacity(state.tasks)
        const graph = new DependencyIndex(state.tasks, state.waits, state.products)
        const suspended = new Set(state.waits?.filter(w => w.suspended).map(w => w.taskId))
        const resuming = [...suspended].filter((id) => {
          const owner = graph.task(id).ownerId
          // Restored requests have no pending tool call until a live worker asks again.
          return owner && this.ctx.agents.get(owner)?.status === 'running' &&
            (!graph.blockerCount(id) || graph.versionIssues(id).length)
        }).length
        // Idle children are still occupying slots. Let them settle before reusing the last slot owed to a waiter.
        const available = Math.max(0, slots - resuming)
        const { selected, deferredWriters } = planDispatch(state.tasks, this.age, this.threshold, available, graph)
        if (!selected.length) {
          const done = !this.starting.size && !this.workers.size && state.tasks.every(t => t.status === 'completed' || t.status === 'deleted')
          const advancing = [...this.workers.values()].some(t => !suspended.has(t.id))
          const blocked = !done && !this.starting.size && !advancing && !resuming &&
            (!holders.length || holders.some((task) => {
              const owner = task.ownerId && this.ctx.agents.get(task.ownerId)
              return !owner || owner === root || owner.status === 'idle' || suspended.has(task.id)
            }))
          const cycles = blocked ? graph.cycles() : []
          const missing = blocked && state.tasks.find(task => graph.versionIssues(task.id).length)
          let reason = 'No available worker can advance the remaining tasks.'
          if (missing) reason = 'Check versionIssues for ' + missing.id + ' and select an available output or add its producer.'
          if (cycles[0]) reason = 'Resource cycle among ' + cycles[0].join(', ') + '.'
          const progress = blocked ? 'blocked' : 'running'
          const status = done ? 'review' : progress
          if (state.schedule?.status === 'running') this.decisions.report('running')
          await this.report(status, blocked ? reason : undefined)
          this.advise(graph, available, status, blocked ? reason : undefined)
          return
        }
        this.decisions.report('running')
        const batch = selected.map((task, i) => {
          const ownerId = idle[i] ?? brandString<SessionId>(randomUUID())
          const reserved: TeamTaskSnapshot = { ...task, status: 'dispatching', ownerId, revision: task.revision + 1 }
          if (idle[i]) this.unsent.add(ownerId)
          return { task: reserved, ownerId, reuse: !!idle[i] }
        })
        try {
          await this.journal.appendAndFlush(root, batch.map(item => item.task))
        } catch (error: unknown) {
          for (const item of batch) this.unsent.delete(item.ownerId)
          throw error
        }
        for (const task of selected) this.age.delete(task.id)
        for (const id of deferredWriters) this.age.set(id, (this.age.get(id) ?? 0) + 1)
        for (const { ownerId, task, reuse } of batch) {
          if (!reuse || this.workers.has(ownerId)) this.workers.set(ownerId, task)
        }
        return batch
      })
      if (!reservations) continue
      for (const { task, ownerId, reuse } of reservations) {
        this.starting.add(ownerId)
        void this.launch(task, ownerId, reuse).catch((error: unknown) => this.suspend(error)).finally(() => {
          this.starting.delete(ownerId)
          this.wake()
        })
      }
      this.dirty = true
    }
  }

  private async launch(task: TeamTaskSnapshot, ownerId: SessionId, reuse: boolean) {
    const root = this.root
    const prompt = [{ type: 'text' as const, text: 'Execute assigned Team task ' + task.id + ': ' + task.subject +
      '. Use the matching Team grant, or call team_task_get first if missing. Read named inputs together. Before accessing a new path directly or through a command, request it with team_task_update edit and wait for success. ' +
      'Publish independent work immediately with team_task_create (parent_task_id: ' + task.id + '), even when all slots are busy. ' +
      'Pass on user constraints and continue your part. Prioritize shared outputs. ' +
      'Once an output is stable, release it with team_task_update edit. Drop reads after last use. ' +
      'Use team_task_update complete with the result and latest revision. ' + task.description }]
    const signal = this.lifetime.signal
    let name: string
    try {
      signal.throwIfAborted()
      if (reuse) {
        const agent = this.ctx.agents.get(ownerId)
        if (!agent || !this.workers.has(ownerId)) {
          await this.transition(task, 'pending')
          this.unsent.delete(ownerId)
          this.workers.delete(ownerId)
          return
        }
        this.unsent.delete(ownerId)
        name = this.ctx.subagents.namesOf(agent).self
        await this.ctx.subagents.sendMessage(root, ownerId, prompt, { signal })
      } else {
        const maxDepth = this.ctx.subagents.resolveMaxDepth()
        const activation = await this.ctx.subagents.startActivation({
          provider: this.provider, parent: root, childId: ownerId, prompt, signal, delivery: 'caller',
          label: task.subject, ...(maxDepth === undefined ? {} : { maxDepth }),
        })
        name = activation.name
        void activation.result.catch((error: unknown) => { this.ctx.logger.warn('Team worker failed: ' + String(error)) })
      }
    } catch (error: unknown) {
      this.unsent.delete(ownerId)
      if (!reuse && !this.ctx.agents.get(ownerId) && !signal.aborted) {
        await this.transition(task, 'pending')
        this.workers.delete(ownerId)
        if (error instanceof Error && 'code' in error && error.code === 'ACTIVATION_LIMIT_REACHED') return
      }
      throw error
    }
    if (!signal.aborted) await this.transition(task, 'in_progress', name)
  }

  /** Return only the first active grant corresponding to the dispatched instructions.
   * @param owner - live caller's Session id.
   * @returns detached access, or undefined when a fresh task read is needed.
   */
  initialGrant(owner: SessionId): TeamTaskGrant | undefined {
    const reserved = this.workers.get(owner)
    if (!reserved || reserved.output !== undefined) return
    const state = this.journal.state(this.root)
    if (!state.enabled) return
    const task = state.tasks.find(item => item.id === reserved.id)
    // Later edits can change the instructions. Never supply a newer revision for the original prompt.
    if (task?.status !== 'in_progress' || task.ownerId !== owner || task.revision !== reserved.revision + 1) return
    return { taskId: task.id, revision: task.revision, ...access(task) }
  }

  /** A worker can request its assignment before startActivation returns.
   * @param caller - child already executing its initial prompt.
   * @param id - task requested by the child.
   */
  async accept(caller: Agent, id: TeamTaskId): Promise<void> {
    const task = this.journal.state(this.root).tasks.find(item => item.id === id)
    if (task?.status === 'dispatching' && task.ownerId === caller.id && this.workers.has(caller.id)) {
      await this.transition(task, 'in_progress', this.ctx.subagents.namesOf(caller).self)
    }
  }

  private async transition(task: TeamTaskSnapshot, status: 'in_progress' | 'pending', name?: string) {
    await this.journal.transact(this.root.id, async () => {
      const current = this.journal.state(this.root).tasks.find(t => t.id === task.id)
      if (current?.revision !== task.revision) return
      const { ownerId, ...rest } = task
      await this.journal.appendAndFlush(this.root, { ...rest, status, revision: task.revision + 1,
        ...(name && ownerId && { ownerId, ownerName: name }) })
    })
  }

  /** Release only when the child has actually stopped.
   * @param id - settled child.
   */
  async settled(id: SessionId): Promise<void> {
    if (this.workers.has(id)) {
      if (this.unsent.has(id)) {
        this.workers.delete(id)
        return
      }
      try {
        await this.journal.transact(this.root.id, async () => {
          for (const task of this.journal.state(this.root).tasks) {
            if (task.ownerId === id && holds(task)) {
              await this.journal.appendAndFlush(this.root, { ...task, status: 'failed', revision: task.revision + 1 })
            }
          }
        })
      } catch (error: unknown) {
        this.workers.delete(id)
        await this.suspend(error)
        return
      }
      this.workers.delete(id)
    }
    this.wake()
  }
}
