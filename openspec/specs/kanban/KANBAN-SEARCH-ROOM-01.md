### Requirement: KANBAN-SEARCH-ROOM-01 — The board's search shows its whole hint

Wherever the bar has free room the search field SHALL take it first, up to the width its own hint measures in the font in use (never a fixed ceiling), before the project filters open in the row. At 1440 the hint SHALL be read whole. The field SHALL NOT push another control over the next one or past the edge.

#### Scenario: the bar at 1440
- **GIVEN** the general board in a 1440px window with the sidebar open
- **THEN** the hint SHALL be whole and every control SHALL be inside the bar

#### Scenario: more projects than the row can hold
- **GIVEN** the same board with eight projects
- **THEN** a project filter SHALL open in the row only while the hint is whole, and the others SHALL stay in the menu

> Tests: `tests/e2e/board-review-cures.spec.ts`.
