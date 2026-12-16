---
kind: upgrade-guide
description: "Team task calls require read and write declarations and conflicting claims now fail."
---

# Declare shared task resources

English | [中文](guide.zh.md)

## Change

Agent Teams derives task order from file and directory access. A pending producer can now block a consumer before either has a worker. Releasing a task keeps its planned outputs. Consumers of Team tools and task statuses need to handle resource conflicts, dispatch and failure. Current readers load historical version 2 tasks. Earlier Team readers reject version 3 tasks.

## Migration

1. Replace each `team_task_create` argument `write_scopes` with `writes` entries such as `{"kind":"path","type":"directory","path":"src"}`. Supply `reads` and `writes` even when empty. Use the same fields for `team_task_update` edits.
2. For reads that must precede pending writes, set `"version":"current"` on the read. Default reads wait for planned output. See the [read version record](../../../persistence-changes/2026-12-16-team-read-version.md).
3. Handle `dispatching` and `failed` and coordinate `TEAM_RESOURCE_CONFLICT` with the named holder before retrying.
4. Check `team_graph` for the expected order and `team_resource_list` for grants. To drop an output, edit the writes or yield with revised declarations. The Lead can start automatic dispatch with `team_schedule_start`.
