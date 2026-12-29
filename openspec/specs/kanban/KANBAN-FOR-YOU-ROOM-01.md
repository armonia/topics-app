### Requirement: KANBAN-FOR-YOU-ROOM-01 — In «For you» the empty columns fold and Review has the room

With «For you» on and at least one column holding a card, a column with none SHALL fold to its head (glyph, count, name read downwards), at most 48px wide, and SHALL NOT disappear. At 1440 with the other columns empty Review SHALL be whole inside the row and at least 560px wide. A card carried over a folded column SHALL open it, that one alone, and a drop anywhere in the room it has gained SHALL land there. A folded column of a board where one can write a card SHALL keep its «add» button. With every column empty the words «nothing for you here» SHALL stay. On a phone, where a column is a whole slide, and inside a project's lane, where the columns line up across lanes, nothing folds.

#### Scenario: the review of the morning
- **GIVEN** the board at 1440 on «For you», with cards in Review alone
- **THEN** Review SHALL be whole, and the other columns SHALL be there with their name, folded

#### Scenario: a card carried over a folded column
- **WHEN** a card is carried over the folded «Todo» and dropped where the column has opened
- **THEN** the card SHALL be in Todo

> Tests: `tests/e2e/board-review-cures.spec.ts`.
