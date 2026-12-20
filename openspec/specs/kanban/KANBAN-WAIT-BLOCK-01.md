### Requirement: KANBAN-WAIT-BLOCK-01 — A wait declared with `until_task_id` is a block on that card and ends with it

`wait_for_condition` SHALL accept an optional `until_task_id` (a full card id or its 8-character prefix). When it is given, that card (open, same project, not the waiting card) SHALL become the waiting card's `blocked_by_task_id` and the wait SHALL be marked to end with it; the free-text reason stays as the note. A bad id (unknown, ambiguous, another project, already closed, a loop) SHALL be refused before the wait is written. Free text SHALL NEVER make a block: a reason that names a card without the field is a timed wait like any other. When that blocker reaches done, the wait of every card declared on it SHALL be cleared (`wait_reason`, `wait_since`, `wait_streak`, `dispatch_deferred_until`) and the card SHALL go back to the queue.

#### Scenario: the wait declares a card
- **GIVEN** a card that calls `wait_for_condition` with `until_task_id` naming an open card
- **THEN** that card SHALL be its `blocked_by_task_id` and the reason SHALL stay as the note

#### Scenario: the declared card closes
- **GIVEN** a waiting card blocked by a card through `until_task_id`
- **WHEN** the blocking card goes to done (approve, land or a direct update)
- **THEN** the waiting card SHALL be `queued`, with no `wait_reason` and no deferral window

#### Scenario: free text only
- **GIVEN** a wait whose reason names a card ("aspetta la card <id>", "consegna pronta (card <id> aperta)") but has no `until_task_id`
- **THEN** the card SHALL have no blocker and SHALL keep its window when the named card closes

> Tests: `server/services/tasks.wait-names-blocker.test.ts`.
