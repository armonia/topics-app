### Requirement: KANBAN-WAIT-AFTER-LAND-FAIL-01

When the last system comment of a card is a failed land ("Land NON riuscito"), `wait_for_condition` with a reason that is about the merge, the land or the queue SHALL be refused with 409 `merge_wait_after_failed_land`: the card stays where it is and the answer tells the agent to deliver it again with `status="review"`, which relaunches the land. A wait on anything else, or on a card with no failed land, is unaffected.

#### Scenario: merge wait after a failed land
- **GIVEN** a card whose last system comment is "Land NON riuscito"
- **WHEN** the agent calls `wait_for_condition` with reason "attendo il merge"
- **THEN** the call SHALL be refused and the card SHALL NOT go back to todo

> Tests: `server/lib/wait-after-failed-land.test.ts`.
