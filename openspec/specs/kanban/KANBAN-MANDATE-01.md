### Requirement: KANBAN-MANDATE-01 — A task's drawer says what the card asks as it opens

«Done when» and the description SHALL be read with no gesture, first in the conversation column, on every width. «Done when» SHALL never be cut. A long description SHALL show its first lines, say how many characters it has and open whole on a button. Where the thread keeps most of the column the two SHALL stay on top while it scrolls, because a thread opens at its tail; where it does not (a phone with a delivery to judge) they SHALL scroll with it. «More» SHALL hold the settings and SHALL NOT repeat them. On a card to judge «Done when» stays beside the buttons that decide (KANBAN-135) and is written there. A card still open that lacks one of them SHALL offer to write it; a closed one SHALL NOT.

#### Scenario: a card opened from the board
- **GIVEN** a card in Todo with «Done when» and a description of four paragraphs
- **WHEN** a person opens it
- **THEN** «Done when» whole and the first lines of the description SHALL be on screen, with nothing opened

> Tests: `tests/e2e/board-review-cures.spec.ts`.
