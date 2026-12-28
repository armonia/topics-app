### Requirement: KANBAN-CARD-MENU-01 — A task has one right-click menu, the same in every view

The menu of a task SHALL have the same rows on a card and on a row of the table: open the card, open its session when there is one, copy the task, copy the link, move to a status, priority, snooze, archive (or restore). «Move to» and «Priority» SHALL be levels with the current value ticked. Moving SHALL follow the drawer's rule: a still card sent to «In progress» goes to Todo, and it is said. Picking a row SHALL NOT open the card.

#### Scenario: moving without dragging
- **GIVEN** a card in Backlog, on the board or in the table
- **WHEN** the person opens its menu and picks «Move to», «Todo»
- **THEN** the card SHALL be in Todo

> Tests: `tests/e2e/board-review-cures.spec.ts`.
