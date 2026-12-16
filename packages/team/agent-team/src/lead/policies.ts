/** Per-service extensions for Lead decisions. Scheduling state belongs to each root. */
import { TeamError } from '../error.ts'
import type { TeamLeadAction, TeamLeadEvent } from '../types.ts'
import { leadStrategies, type TeamLeadStrategies, type TeamLeadStrategy } from './strategies.ts'
import { leadTriggers, type TeamLeadTriggers } from './triggers.ts'

/** Plugins may replace a single condition or decision through a Cordis effect. */
export interface TeamLeadPolicyRegistry {
  /** Replace an advisory trigger. Active schedulers recheck the board on install and removal.
   * @param kind - condition to replace.
   * @param trigger - synchronous rule for the matching facts.
   * @returns disposer restoring the built-in rule.
   */
  registerTrigger<K extends keyof TeamLeadTriggers>(kind: K, trigger: TeamLeadTriggers[K]): () => void
  /** Replace the decision made when the next matching event is delivered.
   * @param kind - event discriminant.
   * @param strategy - synchronous decision over the event, including events already in the queue.
   * @returns disposer restoring the built-in strategy.
   */
  registerStrategy<K extends keyof TeamLeadStrategies>(kind: K, strategy: TeamLeadStrategies[K]): () => void
}

function register<T extends object, K extends keyof T>(overrides: Partial<T>, kind: K, entry: T[K], changed?: () => void) {
  if (overrides[kind]) throw new TeamError('A Lead policy is already registered for ' + String(kind), 'TEAM_POLICY_CONFLICT')
  overrides[kind] = entry
  changed?.()
  let installed = true
  return () => {
    if (!installed) return
    installed = false
    overrides[kind] = undefined
    changed?.()
  }
}

/** Built-in conditions and strategies remain independent of the FIFO and Team journal. */
export class TeamLeadPolicies implements TeamLeadPolicyRegistry {
  private readonly strategies: Partial<TeamLeadStrategies> = {}
  private readonly triggers: Partial<TeamLeadTriggers> = {}

  /** @param changed - request a fresh board transaction when an advisory rule changes.
   * @param failed - report an extension failure separately from a committed board operation.
   */
  constructor(private readonly changed: () => void, private readonly failed: (kind: keyof TeamLeadTriggers, error: unknown) => void) {}

  registerTrigger<K extends keyof TeamLeadTriggers>(kind: K, trigger: TeamLeadTriggers[K]): () => void {
    return register(this.triggers, kind, trigger, this.changed)
  }

  registerStrategy<K extends keyof TeamLeadStrategies>(kind: K, strategy: TeamLeadStrategies[K]): () => void {
    return register(this.strategies, kind, strategy)
  }

  /** A broken extension must not turn a committed edit into a failed task update.
   * @param kind - candidate condition.
   * @param evaluate - supply detached evidence to the selected rule.
   * @returns the rule's decision, using the built-in rule if the extension throws.
   */
  evaluate<K extends keyof TeamLeadTriggers, T>(kind: K, evaluate: (rule: TeamLeadTriggers[K]) => T): T {
    const rule = this.triggers[kind]
    if (rule) {
      try {
        return evaluate(rule)
      } catch (error) {
        this.failed(kind, error)
      }
    }
    return evaluate(leadTriggers[kind])
  }

  /** Evaluate the current strategy on detached evidence.
   * @param event - the queue head, retained if the strategy fails.
   * @returns the decision for this delivery.
   */
  decide(event: TeamLeadEvent): TeamLeadAction {
    const strategy: TeamLeadStrategy = this.strategies[event.kind] ?? leadStrategies[event.kind]
    try {
      return strategy.decide(structuredClone(event))
    } catch (cause) {
      throw new TeamError('Lead strategy failed for ' + event.kind + '. Retry after correcting the strategy.', 'TEAM_STRATEGY_FAILED', { cause })
    }
  }
}
