### Requirement: KANBAN-SEARCH-ROOM-01 — The board's search shows its whole hint

Wherever the bar has free room the search field SHALL take it first, up to what its own hint needs, before the project filters open in the row. At 1440 the hint SHALL be read whole. The field SHALL NOT push another control over the next one or past the edge.

#### Scenario: the bar at 1440
- **GIVEN** the general board in a 1440px window with the sidebar open
- **THEN** the hint SHALL be whole and every control SHALL be inside the bar

> Tests: `tests/e2e/board-review-cures.spec.ts`.
