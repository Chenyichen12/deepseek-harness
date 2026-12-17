---
description: "Task and resource tools and shared-task guidance for Team-enabled Sessions."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-agent-team

English | [中文](README.zh.md)

## Summary

This package lets every agent in a subagent tree create, claim, and complete shared tasks. It adds task and resource schemas and shared-board guidance. Ordinary subagent controls own discovery, messaging, interruption, and inbox waiting. The base bundle loads the service and tools; new Sessions default to Team mode off.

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

Team tools are offered to an Agent only while its root Session enables Team mode. Prompt providers read the same selection when evaluated. Ordinary subagent controls remain available.

Mount this package with `@deepseek-ai/dsh-agent-team` when models need the shared board. The root and descendants receive identical task schemas and task policy.

### When to choose it

Choose it whenever the Team domain is mounted and models should use the board; without it, the board is reachable only through `ctx.agentTeams`. Teammates are created and reached through the standard `subagent`, `subagent_fork`, `send_message`, `list_agents`, and `interrupt_agent` tools, so the composition also needs `@deepseek-ai/dsh-tool-subagent` and `@deepseek-ai/dsh-tool-subagent-control`.

### Smallest working example

The plugin takes no configuration; mount it beside the Team domain as in the [agent-team setup](../agent-team/README.md#smallest-working-setup):

```yaml
- id: tool-agent-team
  name: '@deepseek-ai/dsh-tool-agent-team'
```

A row that sets `interrupt`, `freshProvider`, or `forkProvider` does not activate, and dsh names the key in its startup warning. The [upgrade guide](../../../docs/upgrade-guide/v0.2.1-rc.2/agent-team-subagents/guide.md) maps the removed tools and keys to their replacements, and the generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-agent-team) records the empty configuration.

Ask the Lead to start a subagent to review the diff, add a review task, and wait for its result. The `description` explains the subagent’s work; the returned name addresses it.

### What the model can do

The task tools complement the ordinary subagent controls:

- **Manage the task board** — `team_task_create`, `team_task_list`, `team_task_get`, and `team_task_update` add, browse, read, and update shared tasks.
- **Wait for inbox input** — `wait_agent` belongs to `@deepseek-ai/dsh-tool-subagent-control` and remains available without this package.
- **Create and reach teammates** — `subagent`, `subagent_fork`, `send_message`, `list_agents`, and `interrupt_agent` come from the subagent tool packages and are unchanged by this package.

Task `owner` arguments accept the names that `list_agents` shows: `lead`, a full name such as `reviewer/checker`, or a Session id. Task results report `owner` as that name, or as the Session id when the owner has no name; `unowned: true` filters tasks without an owner, while `unowned: false` selects assigned tasks. The `owner` and `unowned` filters cannot be combined. The Team service authorizes `ownerId` Session ids and saves the full name in `ownerName` at assignment. The root can reassign a task to itself or a reachable continuable descendant. Historical roster entries grant no authority. While a worker runs, the Lead gets `TEAM_TASK_BLOCKED` if it tries to change that worker’s access, replace the owner, release, complete or delete the task. Request a handoff with `send_message` and read the latest revision after the worker yields. Other agents claim ready tasks themselves. Updates enforce ownership and revision checks.

Pass `reads` and `writes` on creation. Each item looks like `{"kind":"path","type":"file","path":"src/index.ts"}`. Use `directory` for a subtree. Shared reads can run together. A read normally consumes planned output. Add `"version":"current"` to a read when it must precede pending writes. The graph derives these prerequisites in `resourceBlockedBy`. Use `blocked_by` for additional ordering and `parent_task_id` to record the source of a subtask.

Select a particular output with `"producer":"task-1"` or `"version":1` on a read. Call `team_resource_get` with `{"id":"path:src/index.ts"}` for the version and writer IDs. Check `versionIssues` before replanning an unavailable input. See [resource ordering](../agent-team/README.md#resource-graph).

With `team_task_update`, `edit` replaces a list, omission preserves it and `[]` clears it. A Worker waits automatically for contested access and gives up its execution slot. Set `wait_for_resources: false` for an immediate conflict when negotiating. Use `yield` with revised declarations and handoff `output` to give up the entire assignment.

At startup, Team guidance asks agents to request new inputs and outputs before accessing them directly or through commands. File tools and searches never expand grants or suspend a Worker. After a local `write`, `edit`, `apply_patch` or `str_replace_editor` change, the plugin reports confirmed mutations without changing the task revision. A single active assignment receives even undeclared outputs. With several assignments, only a unique matching write declaration identifies the producer.

The `team:grant` runtime context gives a scheduled worker its own `task_id`, `expected_revision`, `reads` and `writes` for the first active revision. It is absent during dispatch, after edits or completion and when the task carries a handoff. Use `team_task_get` if the grant is absent or stale. Task updates always check the revision.

Publish one task per independent output as soon as its scope is known. Include user constraints in each description. Multiple tasks can declare the same path, even when every worker slot is occupied. In Team mode, delegation and workflow guidance directs ordinary parallel work to the board. Turning Team mode off restores the original guidance.

For a major plan change, pause new dispatches if necessary. Redirect explicit dependencies with `set_dependencies`, delete obsolete pending tasks and publish replacements. Update each affected `phase` to match the revised plan. Preview and apply pending resource changes together with `team_graph_plan`, then resume with the new `plan`. Running workers retain their grants until they release them or yield.

After starting dispatch or handling an event or message, the Lead calls `team_schedule_wait` alone if dispatch remains active and no action is pending. The [Team service](../agent-team/README.md) delivers one event with the strategy for its `event.kind`. The call suspends when no event is ready. The Lead uses `strategy.action` and `strategy.tools` to handle the event before waiting again. User input or a direct message returns `inputPending: true` and leaves queued events untouched. Only finish after receiving `schedule_review` and verifying the outputs. Pass the returned `revision` to `team_schedule_finish`.

For a `resource_hold_review` event, `team_graph` shows who holds the resource and how many tasks they could unblock (`unlocks`). A task’s optional `hold` highlights its highest-priority resource. `heldMs` measures occupancy. `waiting` counts distinct current waiters, `oldestWaitMs` gives the longest continuous wait and `waiterMs` sums their waits. `reviewed` indicates that the scheduler has queued a review.

Compare `gainedReady`, `lostReady` and `cyclicTasks` with `team_graph_plan`. By default, preview simulates an active task yielding. Set `keep_running: true` on an in-progress task in `changes` to simulate its owner releasing part of a grant and continuing. For example, after publishing a stable module, the owner could keep writing tests while others consume the module. Ask the owner to stop accessing the released resource before narrowing its declaration with `edit`. Only the Lead can submit `apply: true`, and only for pending tasks without `keep_running`.

`retryableEdits` counts outstanding requests separately from newly ready tasks. Suspended Workers automatically retry when blockers release access. `reblockedEdits` shows the cost to other Workers. A preview reserves no access.

### What success and failure look like

Task tools return a task view or a page of views. Each view includes `reads` and `writes`. `resourceBlockedBy` identifies outstanding resource prerequisites and `conflicts` lists contested paths and holders. Stale revisions, unauthorized actions and unready tasks return errors.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the adapter and points at the code that realizes them; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The adapter is built on four commitments:

- **Session-selected tools.** The adapter adds the shared task tools to each Agent whose root Session has Team mode enabled; the service resolves tree authority when called.
- **One tool family.** Team registers no messaging, listing, or interruption tool; the standard subagent tools serve Leads and teammates alike.
- **Declared results, compact JSON.** Every tool declares its complete result schema and renders that value as compact JSON, so the compiler checks `execute` against what the model is promised and no result spends tokens on indentation.
- **The domain owns authority.** Tools delegate to `ctx.agentTeams`, which enforces Lead authority and revision checks; the adapter adds no weaker path.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry, removed-key rejection, Team policy and per-Agent Team tools |
| [`src/file-products.ts`](src/file-products.ts) | Report confirmed local file mutations after execution |

### Policy and tools

One plugin registration provides a dynamic `team:policy` section and Team tools in an `AgentToolRegistry` that `ctx.tools` includes. The section and each Agent's tool set follow the Agent's root Session selection, including fork children. An unavailable root disables Team tools and guidance. Tree authority comes from `ctx.subagents.rootOf(agent)`; task owners remain Session ids in `ctx.agentTeams`. Owner arguments resolve through `ctx.subagents.resolveName()`, which grants no authority. Results replace the saved `ownerId` and `ownerName` fields with `owner: ownerName ?? ownerId`. Displaying a task or editing its content requires no descendant catalog reads. Identity, discovery, communication, and inbox waiting belong to [subagent controls](../../subagent/tool-subagent-control/README.md) and keep that ownership when Team mode switches; enabling Team mode removes only their result report instruction. The subagent runtime delivers final results.

### Scoped registration and teardown

The plugin sets an Agent's task tools when the Agent is created, forked, or resumed, and when a child joins its tree on `subagent/start`; a failure to read the root's mode, other than for a child without a live root, fails the Agent's creation. It updates every Agent on a `team/mode` Session event and after `agent/disposed`, so a child whose root is gone loses them, and it updates the Agents that exist when it loads. Policy text is evaluated during prompt assembly. After the policy has been admitted, disabling Team mode appends a notice withdrawing it; unloading this plugin appends its retirement notice on the next accepted assembly. A task tool withdrawn while a step runs fails that step's unstarted calls as `UNKNOWN_TOOL`, and task operations check the current mode before starting. Plugin disposal removes all registrations through their owning effects.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the domain service to the subagent controls and the exact schemas.

- [agent-team package](../agent-team/README.md) — the `ctx.agentTeams` domain service behind these tools.
- [Agent Teams subsystem](../../../docs/subsystems/agent-team.md) — durable Team types and service API.
- [Subagent control tools](../../subagent/tool-subagent-control/README.md) — messaging, listing, interruption, and inbox waiting.
- [Generated tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-agent-team) — every tool schema the model receives.

-----

<a id="model-experience"></a>
## Model Experience

### Team policy system prompt

#### What the model sees

Every Team member's system prompt carries one `team:policy` section; the Lead and every teammate see the same text:

##### Team policy

```markdown
Agent Teams is available in this session. Default to parallel execution. Many agents can work in this workspace at once. Honor the user's scope, limits and requests for extra caution.

Use declared resources immediately. Before you or a program you run reads or writes any other workspace path, request it with team_task_update (action edit, task_id, expected_revision). Include search roots, script inputs and generated files. Send each changed reads or writes list in full, keeping paths still in use. Omit unchanged lists. Wait for the edit to succeed before using new paths. Use the returned revision for your next update.

Anyone can publish work immediately with team_task_create. Split by deliverable. Issue one call per distinct task in the same response. Keep briefs short. Include acceptance criteria and applicable user constraints on tools, scope and paths. Do not wait for approval, free slots or another task to finish before publishing in-scope work. Publish known producers before consumers, including work across milestones.

Declare narrow workspace-relative files or directories in reads and writes, including script outputs. Use [] for none. Readers share access. The scheduler orders producers before consumers and serializes overlapping writes. For a specific input, set producer to its task id or version to its exact number. Check team_resource_get for the latest version and writer. If the input was replaced, replan before reading it. Reserve blocked_by for other prerequisites.

As Lead, when outputs and paths are clear, publish tasks in your first response. Leave input inspection to the owners. Otherwise run discovery alongside known work. Start once with team_schedule_start and a concise goal. Add plan milestones only for useful decisions. When dispatch is active and you have no action to take, call team_schedule_wait alone. Do not poll workers or the board. If inputPending is true, address incoming messages. Otherwise use event.kind, strategy.action and strategy.tools to handle the current event. At each decision, publish newly independent work.

For a major plan change, pause dispatch with team_schedule_pause if affected tasks could start. Keep running owners in control of their access. Use team_task_update to redirect explicit dependencies and delete obsolete pending tasks. Publish replacements. Preview pending read/write changes together with team_graph_plan, then apply with current revisions and resume with team_schedule_resume and the revised plan. Only call team_schedule_finish after receiving schedule_review and verifying outputs.

Workers use the matching Team grant directly. If missing or stale, get the current assignment with team_task_get. Batch independent reads. Publish independent discoveries early with team_task_create and parent_task_id, even at the delegation depth limit. Continue your own work. Drop reads after last use. Publish stable outputs before releasing writes. A contested edit waits for access by default. To negotiate instead, set wait_for_resources to false and use send_message before escalating. Stop work on requeued tasks. Complete on the board with output and the latest revision. Message the Lead only for decisions.
```

#### Token effect

The section is a fixed cost on every request of every Team member.

#### KV Cache effect

The text is identical for the Lead and every descendant and does not change while the plugin stays loaded, so it keeps a stable system-prompt prefix, including between a parent and its `subagent_fork` child. Loading or unloading the plugin changes the system prompt of every member and invalidates their cached prefixes.

### Task tool schemas

#### What the model sees

Members share task, resource and graph schemas in the [generated tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-agent-team). The service checks authority when a member tries to commit a plan or reassign a task.

#### Token effect

The schemas are a fixed cost per request. Tool results add compact JSON; `team_task_list` returns at most 100 tasks per page. An owner name is usually shorter than the 36-character Session id it replaces.

#### KV Cache effect

The Lead also receives dispatch controls, so its tool list differs from a worker’s. Tool results append after the reusable prefix. Loading or unloading the plugin changes every member's tool list and invalidates their cached prefixes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits describe what the policy and tools cannot guarantee for a team. They are current package constraints, not a comparison with other collaboration surfaces.

- **External processes** — Shell commands, generators and remote hosts require explicit resource declarations. The plugin cannot observe their individual reads or writes.
- **Task authority needs a live root** — tool availability does not guarantee that the caller’s root remains available when an operation executes.
- **No Web controls** — browser task-board presentation is outside this runtime package.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
