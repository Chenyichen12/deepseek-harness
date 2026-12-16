/** Per-root dispatch over the shared Team transaction queue. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { TeamError } from './error.ts'
import type { TeamJournal } from './journal.ts'
import { conflicts, holds } from './resources.ts'
import { diagnose } from './diagnostics.ts'
import { taskReady } from './task-view.ts'
import type { TeamSchedule, TeamTaskId, TeamTaskSnapshot } from './types.ts'

/** Pick a low-contention task, protecting repeatedly bypassed writers.
 * @param candidates - ready tasks in creation order.
 * @param age - dispatch counts since each writer became ready.
 * @param threshold - bypass limit.
 * @returns the next compatible task, if any.
 */
export function pickTask(candidates: TeamTaskSnapshot[], age: Map<TeamTaskId, number>, threshold: number) {
  if (!candidates.length) return
  const overdue = candidates.find(t => (age.get(t.id) ?? 0) >= threshold)
  const scores = candidates.map(task => ({ task, count: new Set(conflicts(task, candidates).map(item => item.taskId)).size }))
  const selected = overdue ?? scores.reduce((a, b) => a.count <= b.count ? a : b).task
  for (const task of candidates) {
    if (task === selected) age.delete(task.id)
    else if (task.writeScopes.length) age.set(task.id, (age.get(task.id) ?? 0) + 1)
  }
  return selected
}

/** One live root's dispatch loop. No activation handles are restored from checkpoints. */
export class TeamScheduler {
  private pressure = ''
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

  /** Stop new reservations synchronously when Team mode is disabled. */
  pause(): void {
    this.active = false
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
    if (status !== 'running') this.pressure = ''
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
    if (milestones && ((action !== 'start' && action !== 'resume') || milestones.includes('') ||
      new Set(milestones).size !== milestones.length)) {
      throw new TeamError('Use unique nonempty milestones only on start or resume', 'TEAM_INVALID_ARGUMENT')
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
    this.active = false
    this.ctx.logger.warn('Team dispatch paused: ' + String(error))
    if (!this.lifetime.signal.aborted) {
      await this.journal.transact(this.root.id, () => this.report('paused', String(error)))
        .catch((failure: unknown) => this.ctx.logger.warn('Team status save failed: ' + String(failure)))
    }
  }

  private advise() {
    const { available, ready, resourceBlocked, dependencyBlocked, hotspots } = this.status()
    const state = this.journal.state(this.root)
    const failed = state.tasks.filter(t => t.status === 'failed').map(t => t.id)
    const spare = available > 0 && !ready && !resourceBlocked && state.tasks.some(t => t.status === 'in_progress' || t.status === 'pending')
    const key = spare || hotspots.length || failed.length
      ? JSON.stringify([spare, hotspots.map(h => h.resource).sort(), failed]) : ''
    if (this.pressure === key) return
    this.pressure = key
    this.ctx.logger.info('team/pressure ' + JSON.stringify({
      teamId: state.id, available, ready, resourceBlocked, dependencyBlocked, hotspots, failed,
      writeHotspotThreshold: this.writeHotspotThreshold,
    }))
    if (!key || this.root.status !== 'running') return
    this.root.steer(createUserMessage({ source: { kind: 'team-notice', teamId: state.id }, content: [{
      type: 'text', text: 'Team capacity available: ' + available + ', write hotspots: ' + hotspots.length +
        ', resource waits: ' + resourceBlocked + ', failed: ' + failed.length +
        '. Inspect team_schedule_status and team_task_list. Keep necessary ordering.' +
        (spare ? ' Publish useful independent work.' : '') +
        (hotspots.length ? ' Coordinate with owners to narrow reported hotspots or assign one integrator.' : '') +
        (failed.length ? ' Review failed tasks.' : ''),
    }] }))
  }

  private async drive() {
    const root = this.root
    while (this.active && this.dirty) {
      this.dirty = false
      const reservation = await this.journal.transact(root.id, async () => {
        const state = this.journal.state(root)
        if (!this.active || !state.enabled) return
        const holders = state.tasks.filter(holds)
        const pending = state.tasks.filter(t => t.status === 'pending' && taskReady(state, t))
        for (const task of pending) {
          if (task.writeScopes.length && conflicts(task, holders).length) this.age.set(task.id, (this.age.get(task.id) ?? 0) + 1)
        }
        const priority = pending.filter(t => (this.age.get(t.id) ?? 0) >= this.threshold)
        const ready = pending.filter(t => !conflicts(t, holders).length &&
          (priority.includes(t) || !conflicts(t, priority).length))
        const { running, limit } = this.ctx.subagents.capacityOf(root)
        const idle = [...this.workers].find(id => !this.starting.has(id) && this.ctx.agents.get(id)?.status === 'idle' && !holders.some(t => t.ownerId === id))
        // A child may still be resolving its working directory before runtime admission.
        const admitting = [...this.starting].filter(id => !this.ctx.agents.get(id)).length
        const task = idle || running + admitting < limit ? pickTask(ready, this.age, this.threshold) : undefined
        if (!task) {
          const done = !this.starting.size && !this.workers.size && state.tasks.every(t => t.status === 'completed' || t.status === 'deleted')
          const blocked = !done && !this.starting.size && !this.workers.size &&
            (!holders.length || holders.some(t => t.ownerId && !this.ctx.agents.get(t.ownerId)))
          await this.report(done ? 'review' : blocked ? 'blocked' : 'running',
            blocked ? 'Inspect failed tasks, dependencies, missing owners and available capacity.' : undefined)
          if (!done && !blocked && !this.starting.size && this.active) this.advise()
          return
        }
        const ownerId = idle ?? brandString<SessionId>(randomUUID())
        const reserved: TeamTaskSnapshot = { ...task, status: 'dispatching', ownerId, revision: task.revision + 1 }
        if (idle) this.unsent.add(idle)
        try {
          await this.journal.appendAndFlush(root, reserved)
        } catch (error: unknown) {
          this.unsent.delete(ownerId)
          throw error
        }
        if (!idle) this.workers.add(ownerId)
        return { task: reserved, ownerId, reuse: !!idle }
      })
      if (!reservation) continue
      const { task, ownerId, reuse } = reservation
      this.starting.add(ownerId)
      void this.launch(task, ownerId, reuse).catch((error: unknown) => this.suspend(error)).finally(() => {
        this.starting.delete(ownerId)
        this.wake()
      })
      this.dirty = true
    }
  }

  private async launch(task: TeamTaskSnapshot, ownerId: SessionId, reuse: boolean) {
    const root = this.root
    const prompt = [{ type: 'text' as const, text: 'Execute assigned Team task ' + task.id + ': ' + task.subject +
      '. Read team_task_get before working. If this assignment is large, consider splitting it and publishing independent subtasks with ' +
      'team_task_create (parent_task_id: ' + task.id + '). Use narrow resource declarations and continue your own part. ' +
      'Complete it with the latest revision and report the result. ' + task.description }]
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
          provider: this.provider, parent: root, childId: ownerId, prompt, signal, delivery: 'parent',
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
      await this.journal.transact(this.root.id, async () => {
        for (const task of this.journal.state(this.root).tasks) {
          if (task.ownerId === id && holds(task)) {
            await this.journal.appendAndFlush(this.root, { ...task, status: 'failed', revision: task.revision + 1 })
          }
        }
      })
      this.workers.delete(id)
    }
    this.wake()
  }
}
