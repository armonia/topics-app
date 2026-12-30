### Requirement: KANBAN-REVIEW-PARTS-01: Review is in two parts, and the server says which one a card is in

The Review column SHALL be drawn in two parts: what is up to the person first, then what goes on by itself. The part a card is in, what it asks and where it has got to SHALL be read from the card's `reviewPlace` and SHALL NOT be worked out by the client.

A card that asks SHALL be drawn as KANBAN-REVIEW-CARD-01 says, with its question under its name: the asker's own words when `vars.question` carries them, the phrase of its key otherwise. The question SHALL be said once. A card that goes on by itself SHALL be a short row: its name and where it has got to; it SHALL open the card and offer the card's own menu.

The first part SHALL always say its number, and that there is nothing to decide when there is not. An empty second part SHALL NOT be drawn. Paging SHALL hold back only cards that ask, and the number SHALL count them all.

A card in review without the field (a server older than it) SHALL be in the first part, with the generic sentence, and SHALL be counted there.

A card of the CI phase that waits for the person SHALL be drawn in the first part of Review, not in the CI column.

The number of the first part, the badge of the board and the bell SHALL be the same for the same cards.

#### Scenario: a question and a running check
- **GIVEN** a card whose agent asked a question and one whose checks are running
- **WHEN** the column is drawn
- **THEN** the first SHALL be under «up to you», with the question once, and the second SHALL be a row under «going on by themselves» saying its checks are running

#### Scenario: a card starts asking
- **GIVEN** a card that goes on by itself
- **WHEN** the server says it is the person's
- **THEN** it SHALL move to the first part without a reload, and the three numbers SHALL go up by one together

#### Scenario: an older server
- **GIVEN** a card in review without `reviewPlace`
- **WHEN** the column is drawn
- **THEN** the card SHALL be in the first part with the generic sentence

> Tests: `client/src/components/Board/ReviewSections.test.tsx`, `tests/e2e/board-review-parts.spec.ts`.
