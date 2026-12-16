/** Per-root dispatch over the shared Team transaction queue. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { milestoneFor } from './task-view.ts'
import { TeamError } from './error.ts'
import type { TeamJournal } from './journal.ts'
import { ResourceIndex, holds } from './resources.ts'
import { diagnose } from './diagnostics.ts'
import { readyTasks } from './dependencies.ts'
import type { TeamSchedule, TeamTaskId, TeamTaskSnapshot } from './types.ts'

/** Select a maximal compatible batch, protecting repeatedly bypassed writers.
 * @param candidates - tasks eligible for reservation in creation order.
 * @param age - dispatch rounds since each writer became eligible.
 * @param threshold - bypass limit.
 * @param slots - available execution slots.
 * @returns selected tasks in dispatch order.
 */
export function pickTasks(candidates: TeamTaskSnapshot[], age: Map<TeamTaskId, number>, threshold: number, slots: number) {
  const index = new ResourceIndex(candidates)
  const ranked = candidates.map((task) => {
    const neighbors = new Set(index.conflicts(task).map(item => item.taskId))
    return { task, neighbors, rank: (age.get(task.id) ?? 0) >= threshold ? -1 : neighbors.size }
  }).sort((a, b) => a.rank - b.rank)
  const excluded = new Set<TeamTaskId>()
  const selected: TeamTaskSnapshot[] = []
  for (const { task, neighbors } of ranked) {
    if (selected.length < slots && !excluded.has(task.id)) {
      selected.push(task)
      age.delete(task.id)
      for (const id of neighbors) excluded.add(id)
    } else if (slots && task.writeScopes.length) {
      age.set(task.id, (age.get(task.id) ?? 0) + 1)
    }
  }
  return selected
}

/** One live root's dispatch loop. No activation handles are restored from checkpoints. */
export class TeamScheduler {
  private pressure = new Set<string>()
  private readonly waiters = new Set<() => void>()
  private active = false
  private dirty = false
  private driving?: Promise<void>
  private readonly workers = new Set<SessionId>()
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
   */
  constructor(private readonly ctx: Context, private readonly root: Agent, private readonly journal: TeamJournal,
    private readonly provider: string, private readonly threshold: number, private readonly writeHotspotThreshold: number) {}

  /** Wait for the next decision or inbox input. Register before checking for already queued input.
   * @param signal - cancellation from the Lead tool.
   * @returns current schedule status and pending input flag.
   */
  async wait(signal: AbortSignal) {
    const cancellation = AbortSignal.any([signal, this.lifetime.signal])
    cancellation.throwIfAborted()
    const { promise, resolve } = Promise.withResolvers<void>()
    const onAbort = () => resolve()
    const offInbox = this.ctx.on('agent/inbox/inserted', ({ agent }) => {
      if (agent === this.root && agent.inbox.nextStep.length) resolve()
    })
    this.waiters.add(resolve)
    cancellation.addEventListener('abort', onAbort, { once: true })
    try {
      if (this.active && this.journal.state(this.root).schedule?.status === 'running' && !this.root.inbox.nextStep.length) {
        await promise
      }
      cancellation.throwIfAborted()
      const { status, revision } = this.status()
      return { status, revision, inputPending: this.root.inbox.nextStep.length > 0 }
    } finally {
      offInbox()
      cancellation.removeEventListener('abort', onAbort)
      this.waiters.delete(resolve)
    }
  }

  private signalDecision() {
    for (const wake of this.waiters) wake()
  }

  /** Stop new reservations synchronously when Team mode is disabled. */
  pause(): void {
    this.active = false
    this.signalDecision()
  }

  /** Stop dispatch when the root or plugin goes away. */
  dispose(): void {
    this.active = false
    this.lifetime.abort()
  }

  /** Report actual tree occupancy, including non-Team children.
   * @returns live schedule state.
   */
  status() {
    const state = this.journal.state(this.root)
    const current = state.schedule
    const capacity = this.ctx.subagents.capacityOf(this.root)
    const admitting = [...this.starting].filter(id => !this.ctx.agents.get(id)).length
    const diagnostics = diagnose(state, Math.max(0, capacity.limit - capacity.running - admitting), this.writeHotspotThreshold)
    return { ...current, ...capacity, ...diagnostics, writeHotspotThreshold: this.writeHotspotThreshold, revision: current?.revision ?? 0,
      status: (this.active ? current?.status ?? 'running' : current?.status === 'finished' ? 'finished' : 'paused') satisfies TeamSchedule['status'] }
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
    if (!await this.ctx.sessions.flush(root.session)) throw new TeamError('Schedule persistence unconfirmed. Inspect the board.', 'TEAM_SCHEDULE_UNCONFIRMED')
    this.ctx.logger.info('team/schedule ' + JSON.stringify({ teamId: state.id, status, running, limit, revision: schedule.revision }))
    if (status !== 'running') {
      this.pressure.clear()
      this.signalDecision()
    }
    if ((status === 'review' || status === 'blocked' || reason) && this.root.status === 'running' && old?.status !== status) {
      root.steer(createUserMessage({ source: { kind: 'team-notice', teamId: state.id }, content: [{
        type: 'text', text: 'Team schedule ' + status + '. Check team_schedule_status and review task results. ' + (reason ?? ''),
      }] }))
    }
  }

  /** Change dispatch admission without cancelling assigned work.
   * @param action - Lead operation.
   * @param revision - review revision required for final acceptance.
   * @param goal - objective and acceptance criteria supplied at start.
   * @param plan - milestones on start or resume, omitted to retain an existing run's plan.
   * @returns current schedule.
   */
  async control(action: 'start' | 'resume' | 'pause' | 'finish', revision?: number, goal?: string, plan?: string[]) {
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
          this.workers.size || this.starting.size || state.tasks.some(t => t.status !== 'completed' && t.status !== 'deleted')) {
          throw new TeamError('Review the latest board before finishing', 'TEAM_TASK_BLOCKED')
        }
        this.active = false
        await this.report('finished')
      } else if (action === 'pause') {
        this.active = false
        await this.report('paused')
      } else {
        if (!this.ctx.subagents.getProvider(this.provider)?.continuable) {
          throw new TeamError('Configure a continuable schedulerProvider: ' + this.provider, 'TEAM_INVALID_CONFIG')
        }
        await this.report('running', undefined, goal?.trim(), milestones)
        this.active = this.journal.state(this.root).enabled === true && !this.lifetime.signal.aborted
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
    this.pause()
    this.ctx.logger.warn('Team dispatch paused: ' + String(error))
    if (!this.lifetime.signal.aborted) {
      await this.journal.transact(this.root.id, () => this.report('paused', String(error)))
        .catch((failure: unknown) => this.ctx.logger.warn('Team status save failed: ' + String(failure)))
    }
  }

  private advise() {
    const state = this.journal.state(this.root)
    const { hotspots } = this.status()
    const failed = state.tasks.filter(t => t.status === 'failed').map(t => t.id)
    const completed = (state.schedule?.plan ?? []).filter((phase) => {
      const tasks = state.tasks.filter(t => t.status !== 'deleted' && milestoneFor(state.schedule?.plan, t.phase) === phase)
      return tasks.length && tasks.every(t => t.status === 'completed')
    })
    const current = new Set<string>()
    const messages: string[] = []
    const collect = (label: string, ids: string[]) => {
      const added = ids.filter((id) => {
        const key = label + id
        current.add(key)
        return !this.pressure.has(key)
      })
      if (added.length) messages.push(label + added.join(', '))
    }
    collect('Completed milestones: ', completed)
    collect('Write hotspots: ', hotspots.map(h => h.resource))
    collect('Failed tasks: ', failed)
    this.pressure = current
    if (!messages.length) return
    this.ctx.logger.info('team/pressure ' + JSON.stringify({
      teamId: state.id, hotspots, failed, completed, writeHotspotThreshold: this.writeHotspotThreshold,
    }))
    if (this.root.status === 'running') {
      this.root.steer(createUserMessage({ source: { kind: 'team-notice', teamId: state.id }, content: [{
        type: 'text', text: messages.join('\n') +
          '\nReview affected work and decide how to advance the plan. Leave unrelated workers running.',
      }] }))
    }
    this.signalDecision()
  }

  private async drive() {
    const root = this.root
    while (this.active && this.dirty) {
      this.dirty = false
      const reservations = await this.journal.transact(root.id, async () => {
        const state = this.journal.state(root)
        if (!this.active || !state.enabled) return
        const holders = state.tasks.filter(holds)
        const { running, limit } = this.ctx.subagents.capacityOf(root)
        const busy = new Set(holders.map(task => task.ownerId))
        const idle = [...this.workers].filter(id => !this.starting.has(id) && !busy.has(id) && this.ctx.agents.get(id)?.status === 'idle')
        const admitting = [...this.starting].filter(id => !this.ctx.agents.get(id)).length
        const slots = idle.length + Math.max(0, limit - running - admitting)
        const pending = slots ? readyTasks(state) : []
        const grants = new ResourceIndex(holders)
        const priority = new ResourceIndex(pending.filter(t => (this.age.get(t.id) ?? 0) >= this.threshold))
        const waiting: TeamTaskId[] = []
        const ready = pending.filter((task) => {
          if (!grants.conflicts(task).length &&
            ((this.age.get(task.id) ?? 0) >= this.threshold || !priority.conflicts(task).length)) return true
          if (task.writeScopes.length) waiting.push(task.id)
          return false
        })
        const selected = pickTasks(ready, this.age, this.threshold, slots)
        if (!selected.length) {
          const done = !this.starting.size && !this.workers.size && state.tasks.every(t => t.status === 'completed' || t.status === 'deleted')
          const blocked = !done && !this.starting.size && !this.workers.size &&
            (!holders.length || holders.some((task) => {
              const owner = task.ownerId && this.ctx.agents.get(task.ownerId)
              return !owner || owner === root || owner.status === 'idle'
            }))
          await this.report(done ? 'review' : blocked ? 'blocked' : 'running',
            blocked ? 'Inspect failed tasks, dependencies, missing owners and available capacity.' : undefined)
          if (this.active && !done && !blocked && state.tasks.some(t => t.status !== 'completed' && t.status !== 'deleted')) {
            this.advise()
          }
          return
        }
        for (const id of waiting) this.age.set(id, (this.age.get(id) ?? 0) + 1)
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
        for (const item of batch) if (!item.reuse) this.workers.add(item.ownerId)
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
      '. Read team_task_get before working. If this assignment is large, consider splitting it and publishing independent subtasks with ' +
      'team_task_create (parent_task_id: ' + task.id + '). Use narrow resource declarations and continue your own part. ' +
      'Record the result on completion with the latest revision. Message the Lead only for decisions. ' + task.description }]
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
        void activation.result.catch((error: unknown) => this.ctx.logger.warn('Team worker failed: ' + String(error)))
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
