### Requirement: KANBAN-COMPOSER-CHIPS-01 — The four choices of a new card have a word and a name

In a composer narrower than 448px project, model, priority and start SHALL each show a glyph and one whole word (the value picked, or the name of the choice), SHALL fit in the row without scrolling, and SHALL NOT share a glyph. At every width each SHALL have an accessible name made of the choice and its value.

#### Scenario: writing a card on a phone
- **GIVEN** the composer open at 390px
- **THEN** the four choices SHALL read «Progetto», «Modello», «Priorità» and the start column

> Tests: `tests/e2e/board-review-cures.spec.ts`.
