### Requirement: KANBAN-TABLET-BAR-01 — On a tablet the board's bar fits, whole

On «All cards», from 768px of window up to 1280, the title's bar SHALL hold the search with its whole hint, «For you | All», the settings and the button «Filters and view» of the phone, and SHALL NOT scroll sideways. The views, and then the project filter, SHALL stay in the bar where it has room for them; a bar too narrow for any of these SHALL keep the button alone. Every other control of the bar and of the filters' row SHALL be in the sheet of that button. The button SHALL say how many filters are on among those the bar does not show, «For you» included. With a finger every target SHALL be at least 44px. On the page «For you» the bar holds the two pages and the search alone (KANBAN-FOR-YOU-LIST-01).

#### Scenario: a tablet with the sidebar open
- **GIVEN** the general board with eight projects at 834, 1024 or 1200px, the sidebar open
- **THEN** nothing SHALL run past the edge, the hint SHALL be whole, and one tap on the button SHALL show every control the bar does not

> Tests: `tests/e2e/board-tablet-bar.spec.ts`.
