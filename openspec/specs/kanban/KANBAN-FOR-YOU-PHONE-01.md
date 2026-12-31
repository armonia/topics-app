### Requirement: KANBAN-FOR-YOU-PHONE-01 — On a phone «For you» opens on the column that has something for the person

Under 768px of window, where the columns are slides, a board opened on «For you» SHALL show first the column that has something for the person: Review while a card there asks them, otherwise the last column with a card counting from the right, Done after every other. With every column empty the row SHALL stay where it is. Picking «For you» from «All» SHALL do the same.

The column SHALL be there from the first drawing, with no travel. When the cards come after the board, the row SHALL move once, and only if nobody has touched the screen. It SHALL NOT move again for cards that arrive later, nor after the person has scrolled; a board one comes back to SHALL be on the column it was left on.

#### Scenario: the board opened on «For you»
- **GIVEN** a phone, and cards that ask in Review alone
- **WHEN** the board opens on «For you», or «For you» is picked from «All»
- **THEN** Review SHALL be the column in front in every frame drawn

#### Scenario: Review has nothing
- **GIVEN** cards of the person in Todo and in Done, and none in Review
- **THEN** Todo SHALL be the column in front

#### Scenario: somebody is already reading
- **GIVEN** a board on «For you» scrolled by hand to another column
- **WHEN** a card arrives in Review, or the person goes to another screen and comes back
- **THEN** the board SHALL be on the column they left

> Tests: `tests/e2e/phone-for-you.spec.ts`, `client/src/components/Board/useForYouLanding.test.ts`.
