/** Single-consumer queue per live Lead. Map insertion order is the publication order. */
import type { TeamLeadAction, TeamLeadEvent, TeamLeadSignal } from '../types.ts'
import type { TeamLeadPolicies } from './policies.ts'

/** One event paired with the strategy selected when the Lead requests it. */
export interface LeadDecision {
  event: TeamLeadEvent
  strategy: TeamLeadAction
}

/** Pending decisions retain their order when new facts update an unresolved condition. */
export class LeadEventQueue {
  private readonly pending = new Map<string, TeamLeadEvent>()
  private sequence = 0

  /** @param policies - resolves the strategy only when the Lead accepts the event. */
  constructor(private readonly policies: TeamLeadPolicies) {}

  /** Whether a waiter can receive an event immediately. */
  get ready(): boolean {
    return this.pending.size > 0
  }

  /** Identify events that still need a current observation before delivery.
   * @param key - outstanding condition.
   * @returns whether the event has yet to be consumed.
   */
  has(key: string): boolean {
    return this.pending.has(key)
  }

  /** Publish a new condition or refresh its evidence in place.
   * @param key - identity of this outstanding condition.
   * @param signal - detached evidence for the decision.
   * @param refresh - update a pending event without repeating an already consumed one.
   * @returns the newly allocated sequence, absent for an existing entry.
   */
  publish(key: string, signal: TeamLeadSignal, refresh = false): number | undefined {
    const previous = this.pending.get(key)
    if (refresh && !previous) return
    const sequence = previous?.sequence ?? ++this.sequence
    this.pending.set(key, { ...signal, sequence })
    if (!previous) return sequence
  }

  /** Remove one obsolete event.
   * @param key - resolved condition to withdraw before the Lead receives it.
   */
  withdraw(key: string): void {
    this.pending.delete(key)
  }

  /** Remove obsolete evidence while preserving the order of the remaining events.
   * @param resolved - identifies waits that no longer exist on the committed board.
   */
  withdrawResolved(resolved: (event: TeamLeadEvent) => boolean): void {
    for (const [key, event] of this.pending) {
      if (resolved(event)) this.pending.delete(key)
    }
  }

  /** Discard outstanding work without reusing sequence numbers. */
  clear(): void {
    this.pending.clear()
  }

  /** Select the oldest pending event. A failing strategy leaves it in place.
   * @returns one decision, or undefined when empty.
   */
  take(): LeadDecision | undefined {
    const entry = this.pending.entries().next()
    if (entry.done) return
    const [key, event] = entry.value
    const strategy = this.policies.decide(event)
    this.pending.delete(key)
    return { event, strategy }
  }
}
