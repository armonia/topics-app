### Requirement: KANBAN-LAND-NODE-QUEUE-02 — A card that leaves its delivery gives its meter slot back

A node delivery being measured SHALL keep its slot only while its card is in progress or in review. When the card is seen elsewhere (todo, backlog, done, archived) for two legs in a row, the meter SHALL end the measure with no verdict: a run still queued for a lane SHALL never start, a running one SHALL have its commands killed and its wait on the CI stopped, and a command not started yet SHALL never start. The throwaway checkout SHALL be released only after the run is over, and then the slot SHALL go to the next card. A card that comes back within a leg SHALL keep the measure it has, and a verdict already reached for a commit SHALL stay valid for that commit. A card that left while it waited for the slot SHALL open no checkout.

#### Scenario: the card goes back to todo with its run queued
- **GIVEN** a measured card whose run waits for a busy lane, and another delivery waiting for the slot
- **WHEN** the card goes back to todo
- **THEN** its run SHALL never start, its checkout SHALL be released, and the other delivery SHALL be measured

#### Scenario: the card leaves with a command running
- **GIVEN** a measured card with a check command running
- **WHEN** the measure is dropped
- **THEN** the command's process tree SHALL be dead before the checkout is released, and no red SHALL be written on the card

#### Scenario: the card comes back with the same delivery
- **GIVEN** a measured card that is out of its delivery for one leg and then in progress again on the same commit
- **WHEN** the round ends
- **THEN** its verdict SHALL be the one of the run already going, started once

> Tests: `server/services/node-delivery-meter.abandon.test.ts`, `server/services/checks-gate.test.ts`, `server/routes/tasks.checks-cancelled.test.ts`, `server/services/review-checks.remote.test.ts`.
