### Requirement: KANBAN-PLAN-FORECAST-01 — Big cards of the Plan have a computed forecast and one brake a day

A BIG CARD SHALL be the milestones with the same title (case and spacing ignored) in one project, one branch per area, plus one branch for the cards placed in it with no area, which SHALL always be counted. No name, id or list of big cards SHALL be fixed in the code. Only mother cards SHALL be counted, in every figure: a sub-card SHALL NOT be, and a mother with no place of her own SHALL go where her sub-card was put. Big cards SHALL be created and edited (name, branches, cards) over the Plan, by a person's client and by an agent on its own board, without `parent_task_id`, and editing SHALL only link and unlink cards. Removing a branch SHALL delete its milestones with their texts and sources, and the agent tool SHALL declare itself destructive.

For each big card the server SHALL keep ready: cards done over total; per branch those at work and those waiting for a person; the date everything is closed at 90%, drawn from the closures of the last four days cut in four-hour blocks; the first such date, written once and only when the history is enough (at least 10 closures in the four days, or, when fewer than 10 cards are open, as many closures as open cards and never fewer than 3, and in either case the oldest of them is at least 24 hours old), and the delay against it; once closed, the real end against the first estimate; at most one brake a day (the queue of open cards costing the most hours; it is only a label with its hours, it stops and moves nothing); and over 14 days the cards closed per day, the median hours from open to close and the share of review exits sent back. A pass SHALL run every 10 minutes and compute only when board, Plan or day changed, with no model. `GET /api/plan/forecast?projectId&title` SHALL return it and a changed forecast SHALL be pushed as `plan:forecast`.

#### Scenario: two areas and a card with no area
- **GIVEN** a big card with two areas and one card with no area
- **WHEN** the forecast is read
- **THEN** it SHALL count the cards of the three branches

#### Scenario: nothing closed in four days
- **GIVEN** open cards and no closure in the last four days
- **THEN** `eta90` SHALL be null

#### Scenario: a mother with sub-cards
- **GIVEN** a counted card with open sub-cards
- **WHEN** the forecast is read
- **THEN** it SHALL count one card

#### Scenario: too little history
- **GIVEN** 3 cards closed in the four days and 40 open
- **THEN** `eta90` SHALL be given and `firstEta90` SHALL be null

#### Scenario: a burst of a few hours
- **GIVEN** 23 cards closed in the last 5 hours, none before, and 40 open
- **THEN** `eta90` SHALL be given and `firstEta90` SHALL be null

#### Scenario: nothing changed
- **GIVEN** no write on board or Plan since the last pass and the same day
- **THEN** the next pass SHALL compute nothing and push nothing

#### Scenario: a computation that takes seconds
- **GIVEN** a forecast slow to compute, on a loaded machine
- **WHEN** the server computes it
- **THEN** it SHALL compute on a reader, and the one writer SHALL only store the result
- **AND** a first date already stored SHALL NOT be replaced

> Tests: `native/server-system-around/src/product/tests.rs`, `server/services/plan-forecast.test.ts`, `shared/plan-forecast.test.ts`, `server/routes/plan-big-card.test.ts`.
