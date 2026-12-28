### Requirement: KANBAN-ONE-DECISION-01 — A card to judge has one button per decision

The drawer of a card in Review SHALL offer approve, send back and archive once each, in one row. «Send back» SHALL carry the text written in the field, when there is any. There SHALL be no second button that only moves the cursor to the field, nor a second word for archiving.

#### Scenario: sending back with a note
- **GIVEN** a card in Review and a sentence in the field
- **WHEN** the person presses «Send back»
- **THEN** the card SHALL go back with that sentence, and no other button on screen SHALL do the same

> Tests: `tests/e2e/board-review-cures.spec.ts`.
