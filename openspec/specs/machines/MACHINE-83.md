### Requirement: MACHINE-83 - A seat limit a person sets on the cloud row holds the launches

`machines.slots` is written only by a person (`PATCH /api/machines/:id`), so any value on the cloud row SHALL be read as a chosen limit. The seats of the cloud row SHALL be the lower of the measured seats and that limit, both in the number shown and in the lane that launches the cards (`cloudSeatCount`). With no limit (NULL) every measured seat SHALL be offered, and 0 SHALL drain the row. The cloud row SHALL accept a limit up to the measurement ceiling (`CLOUD_SLOTS_CEILING`), a paired computer up to 8. An emptied field in Settings SHALL save no limit, never 0.

MISURA: `bun test server/services/task-dispatcher-overflow-cloud-limit.test.ts server/providers/claude-cloud/capacity.test.ts server/services/machine-slots.test.ts` green.

#### Scenario: a limit under the measurement
- **GIVEN** 32 measured seats, a limit of 8 on the cloud row and 40 cards waiting on the cloud
- **THEN** at most 8 sessions SHALL be launched

#### Scenario: no limit
- **GIVEN** 32 measured seats, no limit on the row and the same cards
- **THEN** up to 32 sessions SHALL be launched
