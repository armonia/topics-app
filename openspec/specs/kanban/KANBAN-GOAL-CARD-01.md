### Requirement: KANBAN-GOAL-CARD-01 — An open goal of the Plan is one card of the board, opened in the right panel

For every open goal title of a project the board SHALL draw one card at the head of «In progress», whatever number of areas carry the title (the areas are its groups), with the title, done of total, the expected end, what slows it down and how many of its cards wait for the person (`waitOnPerson`, and no other rule). The linked cards SHALL leave the columns, except those that wait for the person; a command SHALL bring every card back, and a search or a filter SHALL too. The card SHALL open a right panel with the groups and their cards, «To tidy up», and the 14-day trends, where goals are created, renamed, regrouped and deleted through `/api/plan`. «Area» SHALL be a «group by» key.

#### Scenario: one goal across two areas
- **GIVEN** two open milestones with the same title in two areas of a project, with a card in review that waits for the person, one that does not, and a done one
- **THEN** the board SHALL show ONE goal card with 1 of 3 done and 1 waiting
- **AND** only the card that waits SHALL stay in its column, until the command shows every card again

#### Scenario: no forecast yet
- **GIVEN** `GET /api/plan/forecast` answers 404
- **THEN** the goal card SHALL say the date is being worked out; a failed calculation SHALL offer a retry, and an end later than the first estimate SHALL say by how much

#### Scenario: edited from the panel
- **WHEN** a goal is created, renamed, opened on a card and closed again
- **THEN** the panel SHALL show it as it was left, and deleting it SHALL leave its cards on the board

> Tests: `client/src/components/Board/goals.test.ts`, `tests/e2e/board-goal-card.spec.ts`.
