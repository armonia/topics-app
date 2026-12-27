### Requirement: KANBAN-REVIEW-WHOLE-01 — Review is whole before the board scrolls sideways

On the flat board, from a 1280 window up with the sidebar open, Backlog, Todo, In progress and Review SHALL all end inside the row, Review included, with nothing scrolled. To make room the working columns SHALL narrow from 288px, to no less than 260px where the row allows it and to no less than 232px where four columns of 260px cannot fit (1280 with the sidebar open); Review SHALL stay wider than each of them. The width that counts is the board's, not the window's, and opening a card SHALL NOT change it. Where the four cannot fit even so, the columns SHALL keep their usual widths and the row SHALL scroll. Done, when shown, comes after Review, narrows with the working columns, and may be reached by scrolling.

#### Scenario: four full columns on a laptop
- **GIVEN** the board on «All», cards in the four columns, the sidebar open
- **WHEN** the window is 1280, 1440 or 1728 wide
- **THEN** the right edge of Review SHALL be inside the window, with nothing scrolled

#### Scenario: a narrower window
- **WHEN** the window is 1180 wide with the sidebar open
- **THEN** the row SHALL scroll and a working column SHALL be at least 287px wide

> Tests: `tests/e2e/board-review-cures.spec.ts`.
