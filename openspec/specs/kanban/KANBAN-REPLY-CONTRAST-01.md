### Requirement: KANBAN-REPLY-CONTRAST-01 — The reply field of a card reads in both themes

The field where a person answers or corrects a card, on the board, SHALL take its ground from the theme's tokens, and its hint SHALL have a contrast of at least 4.5 in the light and in the dark theme.

#### Scenario: the light theme
- **GIVEN** a card in Review in the light theme
- **THEN** the hint of its field SHALL have a contrast of at least 4.5

> Tests: `tests/e2e/board-review-cures.spec.ts`.
