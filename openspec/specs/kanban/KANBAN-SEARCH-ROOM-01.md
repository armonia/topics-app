### Requirement: KANBAN-SEARCH-ROOM-01 — The search's hint is never cut, and the first project filter comes before the long one

The bar SHALL give its free room in this order: the first project filter, with its number; the search's long hint, whole; the other project filters, as many as fit, the rest in the menu. Where the first filter leaves less than the long hint needs, measured on its own words in the font they are drawn with, the search SHALL show a short hint, whole. A cut hint SHALL NOT be painted, at the first draw or while the window is resized. The field's accessible name SHALL NOT change with the hint. No control SHALL be pushed over the next one, or past the edge at 1440.

#### Scenario: the bar at 1440
- **GIVEN** the general board in a 1440px window with the sidebar open
- **THEN** the hint SHALL be whole and every control SHALL be inside the bar

#### Scenario: more projects than the row can hold
- **GIVEN** the same board with eight projects
- **THEN** a project filter SHALL open in the row only while the hint is whole, and the others SHALL stay in the menu

#### Scenario: the first filter and the long hint do not fit together
- **GIVEN** the same window with «Delivery» lit and two projects, the first with cards in three states
- **THEN** the first project filter SHALL be in the row with its numbers, and the search SHALL show its short hint, whole

> Tests: `tests/e2e/board-review-cures.spec.ts`, `tests/e2e/board-search-hint.spec.ts`, `client/src/components/Board/useSearchRoom.test.ts`.
