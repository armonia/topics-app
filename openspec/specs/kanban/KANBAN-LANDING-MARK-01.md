### Requirement: KANBAN-LANDING-MARK-01: A card says beforehand when its work lands with nobody asked

A card in Todo, In Progress or Review whose work will land with nobody asked SHALL say so in words, not by a glyph alone: in Todo and In Progress «lands on its own» on the card's first line, beside its project, whose name gives way when the room is short; in Review, under «going on by themselves», in the status line («Checks running, then it lands on its own»). A press on the words SHALL open the choice. A card whose work waits for a person's yes SHALL carry none, and a card that is asking now SHALL carry none. No sentence about the rule SHALL stand on the board. What a card will do SHALL be read from the owners in force (`landingOf` over `effectiveOwners`), the same rule the task's page says «whose turn» with.

The choice («Lands on its own») SHALL be the same on the words, in the card's menu and on the task's page: follow the board, saying whether that means yes or no for this card; yes; only after my yes. A card that carries «ask first» SHALL show the last one.

#### Scenario: the project merges by itself
- **GIVEN** a project whose merge switch is on and a card that follows it
- **WHEN** the card is in Todo or In Progress
- **THEN** its first line SHALL say it lands on its own

#### Scenario: changed from the words
- **GIVEN** a card that says it lands on its own
- **WHEN** the person presses the words and chooses «only after my yes»
- **THEN** the words SHALL go

> Tests: `shared/step-owners.landing.test.ts`, `tests/e2e/board-asks-with-answers.spec.ts`.
