---
kind: upgrade-guide
description: "Team task calls require read and write declarations and conflicting claims now fail."
---

# Declare shared task resources

English | [中文](guide.zh.md)

## Change

Agent Teams checks file and directory access before assigning work. Consumers of Team tools and task statuses need to handle resource conflicts, dispatch and failure. Current readers load historical version 2 tasks. Earlier Team readers reject version 3 tasks.

## Migration

1. Replace each `team_task_create` argument `write_scopes` with `writes` entries such as `{"kind":"path","type":"directory","path":"src"}`. Supply `reads` and `writes` even when empty. Use the same fields for `team_task_update` edits.
2. Handle `dispatching` and `failed` and coordinate `TEAM_RESOURCE_CONFLICT` with the named holder before retrying.
3. Check `team_resource_list` for the expected holders. The Lead can start automatic dispatch with `team_schedule_start`.
