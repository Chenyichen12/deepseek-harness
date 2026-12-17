---
kind: upgrade-guide
description: "Team task calls require read and write declarations and conflicting claims now fail."
---

# Declare shared task resources

English | [中文](guide.zh.md)

## Change

Agent Teams derives task order from file and directory access. A pending producer can now block a consumer before either has a worker. Releasing a task keeps its planned outputs. Consumers of Team tools and task statuses need to handle resource conflicts, dispatch and failure. Current readers load historical version 2 tasks. Earlier Team readers reject version 3 tasks. Automatic dispatch delivers Lead decisions through the result of `team_schedule_wait`. Scripts that previously interpreted `team-notice` messages or finished from status alone must consume the ordered events.

## Migration

1. Replace each `team_task_create` argument `write_scopes` with `writes` entries such as `{"kind":"path","type":"directory","path":"src"}`. Supply `reads` and `writes` even when empty. Use the same fields for `team_task_update` edits. Host callers also pass `writes` on creation and update. In `TeamTaskView` and tool results, replace `writeScopes` with `writes` and `writeScopeWarnings` with `resourceBlockedBy` and `conflicts`.
2. For reads that must precede pending writes, set `"version":"current"` on the read. Default reads wait for planned output. See the [read version record](../../../persistence-changes/2026-12-16-team-read-version.md).
3. Request new paths with `team_task_update` before a tool or program uses them. A Worker edit waits for access by default. Use the returned revision. For immediate negotiation on `TEAM_RESOURCE_CONFLICT`, set `wait_for_resources: false`. Handle `dispatching`, `failed` and the `suspended` flag on active tasks.
4. Check `team_graph` for the expected order and `team_resource_list` for grants. To drop an output, edit the writes or yield with revised declarations. The Lead can start automatic dispatch with `team_schedule_start`.
5. If `team_task_update` returns `TEAM_TASK_BLOCKED` for a running worker, ask the owner to edit its access, complete or yield. Pausing dispatch does not stop workers. After a handoff, fetch the new revision before editing, deleting or reassigning the task.
6. Call `team_schedule_wait` alone. Handle external input when `inputPending` is true. Otherwise handle one `event.kind` using `strategy` before waiting again. Confirm that `event.sequence` increases. Verify outputs on `schedule_review` and pass that result’s `revision` to `team_schedule_finish`.
7. Check `team_resource_get` for the resource version and last writer after a local file write. Select an exact version or a producer task when a reader needs a particular output. Older Sessions start at version zero. See the [product record](../../../persistence-changes/2026-12-17-team-products.md).
8. Supply `version` when constructing `TeamResourceView`. Implement `parents` on `TeamResourceDefinition` to list containers affected by a child mutation, outermost first. Replace host calls to `beginAccess` and `finish` with `recordWrites` after confirmed changes. File tools no longer request Team access or emit `fs/before-access`.
