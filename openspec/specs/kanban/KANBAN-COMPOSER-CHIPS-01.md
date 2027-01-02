### Requirement: KANBAN-COMPOSER-CHIPS-01 — The four choices of a new card have a word and a name

In a composer narrower than its full width (656px: a phone, a tablet, a narrow pane) project, model, priority and start SHALL each show a glyph and one whole word (the value picked, or the name of the choice), SHALL fit in the row without scrolling, and SHALL NOT share a glyph. At every width each SHALL have an accessible name made of the choice and its value.

#### Scenario: writing a card on a phone
- **GIVEN** the composer open at 390px
- **THEN** the four choices SHALL read «Progetto», «Modello», «Priorità» and the start column

#### Scenario: writing a card on a tablet
- **GIVEN** the composer open at 834px with the sidebar open
- **THEN** the same four words SHALL be whole and in sight, with nothing scrolled

> Tests: `tests/e2e/board-review-cures.spec.ts`, `tests/e2e/board-at-a-glance.spec.ts`.
