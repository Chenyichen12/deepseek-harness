---
description: "Coordinate subagents through a durable shared task board in Team-enabled Sessions."
kind: "package-reference"
---

# @deepseek-ai/dsh-agent-team

English | [中文](README.zh.md)

## Summary

`dsh-agent-team` adds a durable shared task board to an existing subagent tree. Members use standard subagent tools to discover and contact one another. Team adds compare-and-set task ownership. Mount `dsh-tool-agent-team` for task tools. Members share one checkout.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

New Sessions, including ordinary forks, default to Team mode off. See the [Session-mode upgrade guide](../../../docs/upgrade-guide/v0.2.1-rc.2/session-team-mode/guide.md). Select **Use Agent Teams** in the root Session’s model and reasoning menu. Turning it off hides Team tools and guidance from subsequent steps throughout the tree while retaining tasks and subagents. The saved selection survives restart; a historical task board without a saved selection remains enabled.

Set `defaultEnabled: true` to enable new root Sessions, including ordinary forks, before their first model step. Initialization saves the selection as `team/mode`; a save failure rejects Agent creation. Existing selections take precedence, and resuming a Session never applies the default, including when no selection was saved. Descendants use their live root's mode. The [SDK configuration guide](../../../docs/user/guide/python-sdk.md#enable-team-mode) includes a ready-to-use patch; the standard bundle keeps this option off.

Mode changes take effect without waiting for queued task mutations. Each mutation checks the current mode when it starts: an admitted operation finishes, while queued work is rejected if Team is still off when it starts. Enabling again permits subsequent operations. A failed save leaves an appended selection active; retrying the same selection saves without another mode record.

Add this package when subagents need durable shared task ownership and dependencies. Mount it with `@deepseek-ai/dsh-tool-agent-team` for model tools.

### When to choose it

Choose it when delegated agents must divide and track shared work. Plain subagents suffice when no shared board is needed. Team does not create isolated working directories, coordinate across processes, or automatically release task owners.

### Smallest working setup

<a id="smallest-working-setup"></a>

Mount both Team packages in a composition that already provides continuable subagents, their messaging tools, and durable session storage, such as a profile built on `@deepseek-ai/dsh-base`:

```yaml
# smallest Team addition over a composition with continuable subagents
- name: '@deepseek-ai/dsh-agent-team'
- name: '@deepseek-ai/dsh-tool-agent-team'
```

For example, ask the model to start a subagent to review the diff and track its work on the task board. Configuration fields are optional and validated at startup:

| Field | Default | Meaning |
|---|---|---|
| `maxTasks` | `256` | Maximum non-deleted tasks on the board |
| `defaultEnabled` | `false` | Save Team mode on for new roots without an existing selection |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-agent-team) is the exhaustive source for every accepted field and its JSDoc. A row that sets `maxMembers`, `maxMessageBytes`, or `disposalTimeoutMs` does not activate, and dsh names the key in its startup warning; the [upgrade guide](../../../docs/upgrade-guide/v0.2.1-rc.2/agent-team-subagents/guide.md) lists the replacements.

### Teammates

Ask the Lead to start a subagent with a `description` of its work: `subagent` starts fresh, while `subagent_fork` inherits completed turns. The returned name, such as `reviewer`, addresses the teammate; pass `name` to choose it. Names are unique among one creator's children, while descriptions may repeat.

Every root agent and its descendants form one Team. Task assignment accepts the root or any reachable continuable descendant discovered by the subagent runtime, at any depth. Historical roster records remain readable but grant no assignment authority.

### Messages between teammates

Members use standard `list_agents` to discover the tree and `send_message` to contact another member by name. The subagent runtime owns routing, sender attribution, and cold restoration.

### Shared task board

Any member can create work and declare its reads and writes. The board records the creator separately from the owner. A source task groups split work. Use explicit dependencies for prerequisites outside the declared resources.

A member claims a task to start work, completes it, releases it, or reopens it. The root can reassign a task to itself or any reachable continuable descendant. Other members claim tasks themselves. Every change is compare-and-set, so stale updates cannot overwrite newer work.

Use workspace-relative files and directories. Reads can overlap. A write excludes other readers and writers in the same scope, including descendants of a directory. Claims, assignments and changes check the complete declaration in one Lead transaction. A conflicting edit retains the previous grant and task revision.

Team mode prompts agents to request additional paths before using them, including paths accessed through commands. A conflicting Worker edit can suspend the Worker, which keeps its assignment and lends its execution slot. After reacquiring capacity the runtime rechecks the graph and revision. Cancellation withdraws the request. During a `resource_cycle` the Lead can release a suspended assignment for replanning, invalidating the pending edit.

The Lead can supply an ordered list of unique milestone descriptions in `plan` on start or resume. A task's `phase` matches the full entry or the unique name before a colon. Split tasks inherit their source phase by default. Milestones do not serialize work.

Use `team_schedule_wait` to wait for a milestone, decision or user input. Workers store results in `output`. Adding unfinished prerequisites with `set_dependencies` returns the task to the queue, so stop work and save a handoff first. After a denied access change, contact holders. If negotiation fails, use `escalate` with a description of the unresolved wait.

The Lead publishes independent tasks and calls `team_schedule_start` once with a `goal` describing the objective and acceptance criteria. The goal consumes no slot. At a decision point, the Lead can inspect `team_schedule_status` for available slots, ready work, resource and dependency blockers and overlapping writers. Events identify completed milestones, failed tasks, cycles and write hotspots. Owners can narrow active declarations or prepare changes for a single integrator. The scheduler indexes read and write scopes, reserves compatible tasks in a batch and flushes their assignments before launching workers. It prefers ready tasks with fewer conflicts and fills available subagent slots whenever members add or release work. Set `schedulerProvider` to a continuable provider (default `spawn`). Set `agent-team.config.writeHotspotThreshold` to the minimum number of distinct competing writers that triggers a Lead event (default 5, integer ≥ 2). The board counts each pending or assigned task once per overlapping write scope, including pending dependencies and requested access changes. Completed tasks stop counting immediately. Smaller queues still serialize writes. The `maxWriterBypasses` setting (default 8) limits rounds that bypass waiting writers. Dispatching and in-progress tasks hold resources. A worker that exits without completing its assignment leaves a failed task for the Lead to inspect and reopen.

The board serializes reservations while allowing independent workers to start concurrently. Scheduled workers receive their initial grant and revision in the runtime context once the assignment is in progress. Without a matching grant, workers use `team_task_get` to confirm the assignment and read any handoff. They read known inputs together and look for extra files or tasks only when information is missing. Each assignment asks the worker to publish independent work immediately with `parent_task_id`, pass along applicable user constraints and continue its own work. Even at the delegation depth limit or with every slot occupied, workers can publish tasks. The scheduler dispatches them as resources and slots become available.

Host logs tagged `team/dependency-change` record resource edits and dependency updates with the root, task, actor, revision, previous declarations, request and outcome. Conflicts include holders. Read the task again before acting on an unconfirmed save.

Use `team_schedule_pause` to stop new dispatches and `team_schedule_resume` to continue. Reconcile historical owners before resuming a restored Session. When `team_schedule_wait` delivers `schedule_review`, verify the outputs and pass the returned revision to `team_schedule_finish`. Late work invalidates review and resumes dispatch.

### FIFO events and Lead strategies

After publishing the initial plan, the Lead calls `team_schedule_wait` alone. The scheduler keeps assigning compatible work without waking the Lead for ordinary progress. Each live root has one queue and accepts one waiting consumer. Handle the oldest event and its `strategy` before calling the tool again. `event.sequence` increases in publication order. A repeated condition keeps its position. Resolved conditions can leave gaps. User input and direct messages interrupt the wait with `inputPending` and leave the queue intact.

The tool result records each delivered event and strategy. Host logs tagged `team/lead-event` identify the root, sequence and kind at publication. A manual board sends an inbox prompt to collect a pending escalation or cycle through the same tool. Pausing, disabling Team or unloading the plugin clears live decisions. Resuming evaluates the current board again. The queue is local to the running process.

A host plugin can register one trigger and one strategy per kind through `ctx.agentTeams.leadPolicies`. A trigger evaluates the facts for a milestone, a cycle, competing writers, a failure or an escalated request. For `resource_hold_review`, `delay` returns zero to publish now, a positive delay in milliseconds or `undefined` to await a board change. The configured budget of zero disables timing. If an extension trigger throws, the host logs a warning and evaluates the built-in rule for that observation. The scheduler publishes the transitions `schedule_blocked`, `schedule_review` and `schedule_paused`.

Each of the nine event kinds has a replaceable strategy. At delivery, `decide` recommends an action and tools without changing grants. A failed strategy leaves the event at the head for retry. Removing a registration restores the default. This example changes the trigger for `docs` and suggests an integration owner for hotspots.

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-team'

export const inject = ['agentTeams']

export function apply(ctx: Context) {
  const policies = ctx.agentTeams.leadPolicies
  ctx.effect(() => policies.registerTrigger('write_hotspot', {
    matches: ({ resource, writers, threshold }) => writers.length >= (resource === 'path:docs' ? 8 : threshold),
  }))
  ctx.effect(() => policies.registerStrategy('write_hotspot', {
    decide: ({ resource }) => ({
      action: 'Check whether one owner can integrate changes to ' + resource + ' while others prepare independent patches.',
      tools: ['team_graph', 'team_graph_plan', 'send_message'],
    }),
  }))
}
```

<a id="resource-graph"></a>
### Resource graph

Declare the files a task needs and the files it will produce. For example, an assembly task reading `left.js` and `right.js` waits for both writers even if the Lead publishes the assembly task first. Publish the known producers before starting the schedule. A new declaration cannot reverse a read already in progress.

| Overlapping declarations | Order |
|---|---|
| Two reads | Both can run. |
| Default read and planned write | The writer precedes the reader. A failed producer still blocks consumers until resolved. |
| Read with `"version":"current"` and pending write | The reader precedes the writer. This orders access without copying file contents. |
| Read with `"producer":"task-1"` | Consume that task’s last confirmed output after it releases the grant. Later writers wait for the reader. |
| Read with `"version":1` | Wait for version 1, then read before another writer replaces it. Zero selects the original workspace. |
| Two pending writes | Respect prerequisites. Among independent writers, favor fewer competing writes, then board order. |
| Incompatible access to a held resource | The holder keeps its grant until it changes or releases it. |

`team/resource-write` records confirmed file mutations in order. Each write, deletion or move endpoint advances its own version and each enclosing named directory. A failed call records only mutations that succeeded. Declaring or completing a task creates no version. `team_resource_get` reports `version`, `lastWriterTaskId` and, after the second change, `previousWriterTaskId`. Both ids can name the same task. `team_task_get` lists the latest `products` for that task even after it releases access.

Choose at most one selector per read. A file can change several times while one task holds it. The scheduler admits declared readers after release. A missing, deleted or superseded product appears in `versionIssues` and blocks admission. Revise the input or schedule regeneration. The graph stores metadata and the workspace holds the current bytes.

```mermaid
flowchart LR
    Lead -->|Plan or revise tasks| Board
    Worker -->|Add tasks or edit reads and writes| Board
    Board -->|Current declarations and grants| Graph
    Graph -->|Ready tasks| Scheduler
    Scheduler -->|Reserve and dispatch| Worker
    Graph -->|Cycles or hot resources| Lead
    Graph -->|Active grants and waiting tasks| Reviews
    Reviews -->|Wait budget reached| Lead
    Lead -->|Request safe handoff| Worker
    Scheduler -->|Milestones or failures| Lead
```

Use `team_task_update` with `edit` to replace a changed list. Omitting a list preserves it. An empty list drops that access. Finish using removed files first. To hand work to a different owner, stop safely and `yield` with the revised lists and handoff `output`. The task gives up all grants and waits in the queue. A plain `release` retains the planned inputs and outputs.

Use `team_graph` at a decision point. Edges point from prerequisite to dependent. `unlocks` counts pending tasks with just this blocker. A cycle label groups tasks that need a change. Other work can proceed. Use `team_graph_plan` to compare ready counts and cycle membership after changing declarations. An active task preview assumes the owner yields unless the change sets `keep_running: true`. This option previews the owner continuing with a subset of the same grants. Only the Lead can apply changes, only to pending tasks, with every expected revision checked before the first write. The scheduler cannot dispatch between changes. Each task has its own log entry. After an unconfirmed save, reread every affected task.

For offline analysis, import [`TaskResourceGraph`](src/graph/index.ts) from `@deepseek-ai/dsh-agent-team`. Construct it with `new TaskResourceGraph({ tasks, waits, products }, writeHotspotThreshold)` using a snapshot of canonical declarations. `inspect({})` shows the current order and `preview(replacements)` compares alternate task revisions without starting a Session. It indexes files and enclosing directories and chains writers of the same scope. Dense sets of distinct producers and consumers can still produce many edges. Graph queries page the result. Scheduling prioritizes eligible tasks that unblock other tasks when contention and writer age are equal.

### Reviewing long resource holds

The scheduler tracks each active grant. A pending task or a worker with a denied edit counts once per grant, even if several files overlap one directory. It counts only while active grants are the only remaining prerequisites. Cycles trigger their own notice. Shared reads create no wait.

The scheduler queues a `resource_hold_review` event when the oldest continuous wait reaches `agent-team.config.resourceReviewMinMs` (default 60000) and the sum of current wait durations reaches `resourceReviewBudgetMs` (default 180000). Both use integer milliseconds. Set the budget to 0 to disable timed reviews. With the defaults, one waiter needs 180 seconds, two starting together need 90 seconds and three or more need 60 seconds. The separate writer hotspot threshold still applies.

One timer checks the next deadline against the current graph. A wait ends when its conflict disappears. The Lead receives one review per grant while demand continues. If only pending tasks are waiting and all slots are full, the scheduler defers the notice until capacity returns. A blocked edit from a running worker still qualifies at capacity. Pausing clears the measurements. `team_graph` ranks holders by cumulative wait within the query. Host logs tagged `team/resource-review` record the tasks, grants and thresholds.

For example, a worker has finished `shared.js` and still needs to write `tail.js`. Preview keeping only `tail.js` and check `gainedReady`. If the output is stable, ask its owner to release `shared.js` through `edit`. Keep the grant when another edit is still necessary.

For a running worker, `retryableEdits` lists task IDs whose last blocker would disappear. `reblockedEdits` lists requests that would be blocked again. A suspended call retries automatically. An explicit nonblocking request requires a new `edit`. Each retry checks the latest grants.

For offline analysis, call `ResourceHoldTracker.update(graph.index, now)` on successive board revisions and after the returned delay. Supply monotonic integer milliseconds. `inspect` reads the current measurements without acknowledging a review.

To measure releases in the [keyless repository test](../../../apps/cli/tests/agent-team-headless.e2e.ts), build the workspace, set `DSH_EXAMPLE_MODE=lib` and `DSH_TEAM_HOLD_METRICS=1`, then run `pnpm exec vitest run --config vitest.e2e.config.ts apps/cli/tests/agent-team-headless.e2e.ts -t "reviews a long resource hold" --reporter=verbose --silent=false`. Scripted workers continue processing files while the Lead decides. `TEAM_HOLD_METRICS` reports milliseconds from the first task publication to the last completion. Divide total `activeMs` by total `elapsedMs` for mean concurrency. `blockedMs` sums both readers’ waits for the write grant to end.

### Waiting and interruption

The standard `wait_agent` tool waits for the exact caller’s next-step inbox and works without Team mode; see [subagent controls](../../subagent/tool-subagent-control/README.md#wait_agent). Task changes and Team mode changes do not end waits, add inbox input, or start idle Agents. Use `send_message` when an Agent needs to act on an update.

When the [subagent control plugin](../../subagent/tool-subagent-control/README.md#use-this-package) enables `config.interrupt`, an ancestor can stop a descendant’s current turn with `interrupt_agent`. Built-in configurations disable this tool by default. Interruption keeps unclaimed queued messages and leaves task ownership unchanged.

### What success and failure look like

Success returns the committed task revision. Unknown owners, unready tasks, stale revisions, unauthorized mutations, and exhausted task limits report typed errors.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the service and points at the code that realizes them; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The service is built on four commitments:

- **One tree identity.** The subagent runtime resolves the root and discovers descendants; Team maintains no second membership authority.
- **Durable log, derived state.** The Lead log owns tasks and child catalog facts; each target Agent owns accepted messages.
- **Explicit authority.** Every service method takes the exact live calling `Agent`. An owner or the Lead can edit the task. Only the Lead can reassign it. While a worker is running, only that worker can change its resource declarations or give up the assignment. Pausing dispatch leaves this protection in place.
- **Bounds that fail loud.** `maxTasks` is a validated deployment value, and exhaustion reports a typed error instead of reusing an id.

Task commits stay separate from Agent input waiting; [`wait_agent`](../../subagent/tool-subagent-control/README.md#wait_agent) waits only on the caller’s inbox.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry, configuration validation, and task service registration |
| [`src/lead/`](src/lead/) | Event triggers, FIFO delivery and decision strategies |
| [`src/graph/holds.ts`](src/graph/holds.ts) | Resource wait measurements and next review deadline |
| [`src/graph/products.ts`](src/graph/products.ts) | Version assignment, writer lookup and input selection |
| [`src/graph/dependencies.ts`](src/graph/dependencies.ts) | Execution order and conflict checks. Dispatch and waiting workers share an index until tasks, requests or products change. |
| [`src/task-updates.ts`](src/task-updates.ts) | Explicit edits, suspension, retries and cancellation |
| [`src/task-products.ts`](src/task-products.ts) | Attribution of confirmed writes to live assignments |
| [`src/workspace.ts`](src/workspace.ts) | Host path normalization for declarations and products |
| [`src/task-transitions.ts`](src/task-transitions.ts) | Role checks and proposed task changes without side effects |
| [`src/task-graph.ts`](src/task-graph.ts) | Explicit prerequisites, producer references and resource admission |
| [`src/task-board.ts`](src/task-board.ts) | Revision checks, assignments, graph plans and conflict reporting |
| [`src/journal.ts`](src/journal.ts) | Serialized Lead-log transactions and commit notification |
| [`src/projection.ts`](src/projection.ts) | Replay of saved mode and task records, publishing the `agentTeam` client view |
| [`src/task-view.ts`](src/task-view.ts) | Pure task readiness and write-overlap derivation shared by the task board and client view |

### Team identity and membership

The subagent service resolves the exact live caller’s root through `subagents.rootOf()`. Intermediate creators may be offline. An ordinary Session fork leads a new tree. Team uses that root Session as the board owner without a separate membership object.

### Task assignees

Reassignment resolves the root or a continuable descendant through the same discovery used by `list_agents`. Historical `team/member` records remain in the Session log and cannot authorize assignment.

### Messages and historical mailbox

Peer messaging, Steer delivery, cold resume, and sender framing belong to the subagent runtime. Historical `team/message/queued` and `team/message/delivered` records and `team-message` sources remain decodable but are never delivered or acknowledged.

### Shared task board

Tasks are complete versioned snapshots. Mutations require `expectedRevision`; stale updates report `TEAM_TASK_STALE_REVISION`. Numeric `task-<n>` ids stay within the safe-integer range. Deleted tasks remain replay tombstones but do not consume `maxTasks` or appear in `listTasks()`. Historical `writeScopes` become directory writes on read. Task views always include `reads` and `writes`. `resourceBlockedBy` names prerequisites and `conflicts` identifies contested paths and holders.

### Durability model

Team requires `sessionPersistence` before activation. `Service.init` awaits registration of the `agentTeam` projection before publishing service readiness. The journal retains the returned handle and reads task state through `stateOf(session)`; callers use the Team service rather than registering another reader.

Task mutations honor cancellation before appending `team/task` to the exact live root Session, then await the flush. Cancellation cannot retract an appended record. A failed flush or one with no participating listener raises `TEAM_TASK_PERSISTENCE_UNCONFIRMED` with the task id and revision: the task is already visible, but durability is unknown. Read that task before retrying. Task records remain log-only. No committed task or historical payload generation is rewritten.

Projection checkpoint 11 retains the latest product per task and resource, outstanding requests, task revisions, scheduling activity and recovery metadata. Older checkpoints rebuild from the Lead Session log. Historical roster and mailbox records are ignored. See the [compatibility record](../../../docs/persistence-changes/2026-12-17-team-products.md).

### Disposal

Unloading the service unregisters the projection. The retained handle remains readable and folds Session events on demand while admitted work settles. Team owns no Agent: teammates remain under the subagent runtime, which owns their capacity, settlement, and teardown.

### Browser projection

The `agentTeam` projection publishes non-deleted task views and any failure beside the last valid state. Historical roster and mailbox records cannot cause a task-board projection failure. A failed projection rejects task reads and mutations with `TeamError` `TEAM_STATE_CORRUPT` without appending task events. Mode selections can still be saved and applied, including disabling Team; the projection failure remains visible. Invalid mode payloads retain the last valid selection and publish a projection failure. The [subsystem reference](../../../docs/subsystems/agent-team.md#web-projection) defines the wire types.

The [Web UI](../../client/ui-agent-team/README.md) displays tasks, resources and scheduler state. Ordinary subagent navigation owns the member list; task owner labels display the owner's full name, or its Session id when the owner has no name.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the shared subsystem types to the tool surface, the subagent runtime, and the upgrade guide.

- [Agent Teams subsystem](../../../docs/subsystems/agent-team.md) — durable Team types and the `ctx.agentTeams` service API.
- [tool-agent-team package](../tool-agent-team/README.md) — task tools and shared-board policy.
- [Subagent runtime](../../subagent/subagent/README.md) — continuable children, messaging, interruption, and lifecycle that teammates use.
- [Upgrade guide](../../../docs/upgrade-guide/v0.2.1-rc.2/agent-team-subagents/guide.md) — replacements for the removed Team tools, service methods, and configuration keys.

-----

<a id="model-experience"></a>
## Model Experience

### Task views and errors

#### What the model sees

The model reads task views through task-tool results. Host views and the durable task record identify owners by `ownerId`, a Session id, and retain the immutable full name in optional `ownerName`. Claim and reassignment save both fields together; release, reopening, and unassignment clear both. Historical tasks without `ownerName` display `ownerId`; [task tools](../tool-agent-team/README.md) show the owner's name to the model. Stale updates report the current revision. Task updates do not end `wait_agent`; send an explicit message when a member needs to act on an update.

#### Token effect

Each task result adds a compact task view. Each wait returns at most one decision and its evidence. Ordinary progress updates add no inbox messages.

#### KV Cache effect

Task records stay outside model history. Task results append after the reusable request prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits describe what a team cannot do yet or what needs special operational care. They are current package constraints, not a comparison with other coordination mechanisms.

- **Whole-view broadcasts** — each task change sends the complete non-deleted board to connected browsers.
- **One process** — members can observe shared filesystem edits; this package provides no worktree, remote member, merge, or filesystem lock.
- **Cooperative access** — The graph orders declared access. File and search tools run without consulting the board, so undeclared operations can conflict. The [Team tool plugin](../tool-agent-team/README.md) reports local writes after execution. Other integrations can call `recordWrites` for confirmed changes. Shell commands, generators, external edits and remote hosts do not report versions automatically.
- **Notices reach live local members only** — cold members are not restored, and idle members remain idle until explicitly resumed.

- **Communication stays within one tree** — members cannot message unrelated Teams; only ancestors can interrupt descendants.
- **Membership needs a live Team root** — members keep their Team role when an intermediate creator finishes or is released; a missing root leaves them without an active Team.
- **No automatic ownership release** — inactivity, interruption, process exit, and failed work do not release a task owner.
- **Historical queued messages stay undelivered** — `team/message/queued` records without a matching delivery remain readable in the Lead log, but no member receives them.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers and is explicitly non-authoritative.

#### Future directions

Undecided directions include automatic ownership release and filesystem isolation via worktrees; neither is committed.

</details>
