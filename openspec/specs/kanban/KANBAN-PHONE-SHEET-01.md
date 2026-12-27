### Requirement: KANBAN-PHONE-SHEET-01 — On a phone the board's bar is the search and one button

Under 768px of window the bar SHALL hold the search and one button, «Filters and view», and SHALL NOT scroll sideways. The button SHALL open a sheet with every other control of the bar and of the filters' row, each a target of at least 44px, none past the edge, and SHALL say how many of its filters are on. The filters' row SHALL NOT be drawn under the bar. On the cards the time of the last update SHALL close the chips' row instead of taking one of its own.

#### Scenario: hiding what is in progress
- **GIVEN** the board at 390x844
- **WHEN** the person opens the sheet and hides the cards in progress
- **THEN** nothing SHALL have scrolled sideways, and the button SHALL say that one filter is on

> Tests: `tests/e2e/board-review-cures.spec.ts`.
