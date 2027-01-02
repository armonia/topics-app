### Requirement: KANBAN-GOAL-CARD-01 — An open goal of the Plan is one card of the board, opened in the right panel

For every open goal title of a project that has a card left to do, or one that waits for the person, the board SHALL draw one card at the head of «In progress», whatever number of areas carry the title (the areas are its groups), with the title, done of total (mother cards, as `GET /api/plan/forecast` counts them; no number until it is read), the expected end, what slows it down and how many of its cards really wait for the person (`waitOnPerson` minus the technical waits of KANBAN-VERSIONS-01, and no other rule). The linked cards SHALL leave the columns, except those that really wait for the person; a command SHALL bring every card back, and a search or a filter (owner and channel included) SHALL too. Under a waiting card the panel SHALL show the question it asks the person, or its title alone: never a note of the board, never an amount of money. The card SHALL open a right panel with the groups and their cards, «To tidy up», and the 14-day trends, where goals are created, renamed, regrouped and deleted through `/api/plan`. «Area» SHALL be a «group by» key. A finished or empty goal SHALL take no room in the columns and hide no card: it SHALL be reached from the goals command of the board bar. The goals commands SHALL be in the «group by» menu at any width, and in the bar as buttons only where its other controls leave them room. The cards put in a goal without an area SHALL be a group of it.

#### Scenario: one goal across two areas
- **GIVEN** two open milestones with the same title in two areas of a project, with a card in review that waits for the person, one that does not, and a done one
- **THEN** the board SHALL show ONE goal card with 1 of 3 done and 1 waiting
- **AND** only the card that waits SHALL stay in its column, until the command shows every card again

#### Scenario: a finished goal and an empty one
- **GIVEN** a goal whose cards are all done, with none waiting for the person, and a goal with no card
- **THEN** the columns SHALL show no card for either, and the goals command SHALL list both and open them

#### Scenario: cards with no area
- **GIVEN** `GET /api/plan/big-cards` lists cards with no area under a goal title
- **THEN** that goal SHALL count them and show them in a group of their own

#### Scenario: the date
- **GIVEN** `GET /api/plan/forecast`
- **THEN** the goal card SHALL say it is working the date out only while the read is in flight; on 404 that the date is not available; with no `eta90` that nothing closed lately; a failed calculation SHALL offer a retry, and an end later than the first estimate SHALL say by how much

#### Scenario: a bar with no room
- **GIVEN** a project board at 1440px with the sidebar and the file pane open
- **THEN** the bar SHALL not run past its edge, and the «group by» menu SHALL offer a new goal and the command that shows every card

#### Scenario: edited from the panel
- **WHEN** a goal is created, renamed, opened on a card and closed again
- **THEN** the panel SHALL show it as it was left, and deleting it SHALL leave its cards on the board

> Tests: `client/src/components/Board/goals.test.ts`, `tests/e2e/board-goal-card.spec.ts`.

### Requirement: KANBAN-GOAL-CARD-02 — The goals cost little to keep and to read again

The board SHALL keep between two loads only the areas and open goals, in one `localStorage` entry under a fixed ceiling shared by every board. It SHALL read the plan as `view=goals` returns it, SHALL read again only for events of its own project, and a burst of events, forecasts included, SHALL be one read. The goal panel SHALL be downloaded only when one is opened.

#### Scenario: a large board
- **GIVEN** more goals than the ceiling holds
- **THEN** the oldest boards SHALL leave the entry, and a board larger than it SHALL not be kept

#### Scenario: another project moves
- **WHEN** a card of another project changes
- **THEN** a project board SHALL read nothing

> Tests: `client/src/components/Board/goalsCache.test.ts`, `client/src/components/Board/goalsRefresh.test.ts`, `server/routes/plan.test.ts`.

### Requirement: KANBAN-GOAL-CARD-03 — An open version is as complete as the card of a task

The panel of a version SHALL say, beyond its counts and its groups: when it is finished and what is expected from it, area by area, each written in place through `/api/plan/milestones/:id`; its owner, when one is set; the cards an agent is on right now (a queued card, or one that merely sits in «In progress», is not); the evidence of its deliveries as pictures that open their card; the last step of each card, the latest first; and the done cards, folded. It SHALL have the two widths of the task drawer and share its choice, and from 1280px the wide one SHALL be two columns with their own scroll. The texts SHALL be read only when a version is opened, and what fails to be read SHALL say so and offer a retry; the rest SHALL come from the cards the board already holds, with no other request.

#### Scenario: what it has to reach
- **GIVEN** a version whose area says when it is finished
- **WHEN** the version is opened and the text is changed in place
- **THEN** the panel SHALL show the new text, and it SHALL still be there after a reload

#### Scenario: a queued card
- **GIVEN** a card of the version waiting for its turn and one with an agent on it
- **THEN** only the second SHALL be listed as at work now

#### Scenario: a delivery with a picture
- **GIVEN** a done card of the version with a preview
- **THEN** the picture SHALL be among the evidence, and a click SHALL open that card

> Tests: `client/src/components/Board/goalDossier.test.ts`, `tests/e2e/board-goal-dossier.spec.ts`.
