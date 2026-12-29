### Requirement: KANBAN-MISSING-01 — A card says what it lacks, in words and in grey

A card still open that an agent wrote without what lets it finish by itself SHALL say on its face what is missing («missing: done condition»), not only that something is: a finger has no tooltip. It is a note, not an alarm: the chip SHALL NOT take a warning colour.

#### Scenario: a card with no «Done when»
- **GIVEN** a card opened by an agent without its done condition
- **THEN** the card SHALL say «manca: quando è finita» in grey

> Tests: `tests/e2e/board-review-cures.spec.ts`.
