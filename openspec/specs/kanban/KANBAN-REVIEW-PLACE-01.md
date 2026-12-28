### Requirement: KANBAN-REVIEW-PLACE-01: One computation says whether a card in review is a person's or goes on by itself

A pure function in `shared/` SHALL say, for a card in review, whether it is a person's (with what it asks) or goes on by itself (with where it has got to). It SHALL read the same list of stops the automatic merge reads, so the two cannot disagree.

A card SHALL go on by itself only while somebody is coming for it: a check run, a reviewer, an agent, or a land a person already approved. With nobody coming it SHALL be a person's.

A question classed `technical` or `system` SHALL NOT be quoted to a person as a question. A card with the board's automatic merge off SHALL be a person's once its work is finished, and the answer SHALL say that approving does not merge.

#### Scenario: the reviewer is not coming
- **GIVEN** a green card with no independent verdict, on a board where no review will pass on it
- **WHEN** its place is computed
- **THEN** it SHALL be a person's, saying that no reviewer is coming

#### Scenario: the merge refuses the card
- **GIVEN** a card the automatic merge refuses
- **WHEN** no fact names who is coming for it
- **THEN** it SHALL NOT be said to go on by itself

#### Scenario: automatic merge off
- **GIVEN** a finished card on a board whose automatic merge is off
- **WHEN** its place is computed
- **THEN** it SHALL be a person's and SHALL say that approving does not merge

> Tests: `shared/review-place.test.ts`.
