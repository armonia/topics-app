### Requirement: KANBAN-TOOLBAR-TOUCH-01 — No command of the board is past the edge of its toolbar

At every width, with a finger or a mouse, the board's toolbar SHALL NOT scroll sideways and SHALL draw every command whole. What has no room SHALL be behind the button «Filters and view», which SHALL always be in sight: no arrow is needed to say that the bar goes on, because it does not.

#### Scenario: the narrowest whole row
- **GIVEN** the board of a project at 1280, beside the project's files and the sidebar at its widest
- **WHEN** the person looks for the grouping and the deliveries
- **THEN** nothing is past the edge of the bar, and one tap on the button shows both

> Tests: `tests/e2e/tablet-board.spec.ts`.
