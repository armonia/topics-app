### Requirement: KANBAN-LANDING-MARK-01: A card says beforehand when its work lands with nobody asked

A card in Todo, In Progress or Review whose work will land with nobody asked SHALL carry one small mark, with a tooltip saying why and where to change it. A card whose work waits for a person's yes SHALL carry none, and a card that is asking now SHALL carry none. No sentence about the rule SHALL stand on the board. What a card will do SHALL be read from the owners in force (`landingOf` over `effectiveOwners`), the same rule the task's page says «whose turn» with. The card's menu SHALL offer the choice («Lands on its own»: follow the project, yes, ask first, no).

#### Scenario: the project merges by itself
- **GIVEN** a project whose merge switch is on and a card that follows it
- **WHEN** the card is in Todo or In Progress
- **THEN** it SHALL carry the mark

#### Scenario: changed from the menu
- **GIVEN** a marked card
- **WHEN** the person chooses «No» under «Lands on its own»
- **THEN** the mark SHALL go

> Tests: `shared/step-owners.landing.test.ts`, `tests/e2e/board-asks-with-answers.spec.ts`.
