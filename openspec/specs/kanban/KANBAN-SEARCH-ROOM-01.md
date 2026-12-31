### Requirement: KANBAN-SEARCH-ROOM-01 — The search's hint is never cut, and the first project filter comes before the long one

Where the projects stand on the bar beside the search, their one row SHALL give its room in this order: the first project filter, with its number; the search's long hint, whole; the other project filters, as many as fit, the rest in the menu. Where the first filter leaves less than the long hint needs, measured on its own words in the font they are drawn with, the search SHALL show a short hint, whole. With no project filter in the row, the field SHALL take the room the row leaves it. A cut hint SHALL NOT be painted, at the first draw or while the window is resized. The field's accessible name SHALL NOT change with the hint. No control SHALL be pushed over the next one, or past the edge, at any width, and no tab SHALL lose its name for them: a group that does not fit whole SHALL be in the sheet of «Filters and view».

#### Scenario: the bar at 1440
- **GIVEN** the general board in a 1440px window with the sidebar open
- **THEN** the hint SHALL be whole and every control SHALL be inside the bar

#### Scenario: a strip of tabs, and the project filters in the sheet
- **GIVEN** the general board at 1440 with the tabs on the bar, the sidebar open and five projects
- **THEN** the search SHALL show its long hint, whole, and no room SHALL be left empty beside a shorter one

#### Scenario: more projects than the row can hold
- **GIVEN** the same board with eight projects
- **THEN** a project filter SHALL open in the row only while the hint is whole, and the others SHALL stay in the menu

#### Scenario: the first filter and the long hint do not fit together
- **GIVEN** the same window with «Delivery» lit and two projects, the first with cards in three states
- **THEN** the first project filter SHALL be in the row with its numbers, and the search SHALL show its short hint, whole

#### Scenario: every width of the full row
- **GIVEN** the general board with two projects, «Delivery» lit or at rest, at any window width from 1200 to 1760
- **THEN** wherever the projects stand on the bar, at least one project filter SHALL be in it, and no word SHALL be cut

> Tests: `tests/e2e/board-review-cures.spec.ts`, `tests/e2e/board-at-a-glance.spec.ts`, `tests/e2e/board-search-hint.spec.ts`, `client/src/components/Board/useSearchRoom.test.ts`.
