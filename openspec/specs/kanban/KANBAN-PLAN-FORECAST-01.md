### Requirement: KANBAN-PLAN-FORECAST-01 — Big cards of the Plan have a computed forecast and one brake a day

A BIG CARD SHALL be the milestones with the same title (case and spacing ignored) in one project, one branch per area, plus one branch for the cards placed in it with no area, which SHALL always be counted. No name, id or list of big cards SHALL be fixed in the code. A sub-card with no place of its own SHALL follow its mother; grouping parents SHALL NOT be counted. Big cards SHALL be created and edited (name, branches, cards) over the Plan, by a person's client and by an agent on its own board, without `parent_task_id`, and editing SHALL only link and unlink cards.

For each big card the server SHALL keep ready: cards done over total; per branch those at work and those waiting for a person; the date everything is closed at 90%, drawn from the closures of the last four days cut in four-hour blocks; the first such date, written once, and the delay against it; once closed, the real end against the first estimate; at most one brake a day (the queue of open cards costing the most hours); and over 14 days the cards closed per day, the median hours from open to close and the share of review exits sent back. A pass SHALL run every 10 minutes and compute only when board, Plan or day changed, with no model. `GET /api/plan/forecast?projectId&title` SHALL return it and a changed forecast SHALL be pushed as `plan:forecast`.

#### Scenario: two areas and a card with no area
- **GIVEN** a big card with two areas and one card with no area
- **WHEN** the forecast is read
- **THEN** it SHALL count the cards of the three branches

#### Scenario: nothing closed in four days
- **GIVEN** open cards and no closure in the last four days
- **THEN** `eta90` SHALL be null

#### Scenario: nothing changed
- **GIVEN** no write on board or Plan since the last pass and the same day
- **THEN** the next pass SHALL compute nothing and push nothing

> Tests: `server/services/plan-forecast.test.ts`, `shared/plan-forecast.test.ts`, `server/routes/plan-big-card.test.ts`.
