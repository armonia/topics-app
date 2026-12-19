# blocks-wires-blocker

A card opened with `blocks=<id>` sets `blocked_by_task_id` on the card it names (when that card has no blocker yet), so the blocked card is no longer redispatched in a loop. Requirement: KANBAN-124.
