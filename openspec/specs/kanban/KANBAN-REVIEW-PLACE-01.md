### Requirement: KANBAN-REVIEW-PLACE-01: One computation says whether a card in review is a person's or goes on by itself

A pure function in `shared/` SHALL say, for a card in review, whether it is a person's (with what it asks) or goes on by itself (with where it has got to). It SHALL read the same list of stops the automatic merge reads, so the two cannot disagree.

A card SHALL go on by itself only while somebody is coming for it: a check run, a reviewer, an agent, or a land a person already approved. With nobody coming it SHALL be a person's.

A question classed `technical` or `system` SHALL NOT be quoted to a person as a question. A card its launch ceiling stopped SHALL be a person's, asked whether to try again or close it, never with the ceiling's own accounts. A commit the checks gave no outcome on after every measure SHALL stay in review with one note on the card: no outcome SHALL NEVER send a card back to work, and SHALL NOT write a question. On a board that declares no check the card SHALL NOT be measured, noted or sent back. A node's mirror of another board's card SHALL NOT be measured or sent back by the node: only its origin starts it again. A card with the board's automatic merge off SHALL be a person's once its work is finished, and the answer SHALL say that approving does not merge. While a reviewer has still to look at it, it is the reviewer's.

The server SHALL compute the answer for every card in review it sends, reading the whole thread, and SHALL put it in one field of the card, `reviewPlace`: the section, a phrase as a translation key with its variables (`reason` when it is a person's, `at` when it goes on), and whether approving merges. A card that is not in review SHALL not carry the field. The list and the single card SHALL say the same.

Every count of cards in review that wait for a person SHALL read that field and SHALL NOT decide by itself: the board tab, the bell, the «waits on you» section and `/api/needs-you` say one number for the same cards.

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

#### Scenario: a reviewer has still to look
- **GIVEN** a finished card with automatic merge off, and a scheduled review that has not passed on it yet
- **WHEN** its place is computed
- **THEN** it SHALL go on by itself, saying that the review is coming, and SHALL become a person's once the review has passed

#### Scenario: one number everywhere
- **GIVEN** a board with cards in review of every kind: a money question, a technical question, running checks, red checks nobody is on, a delivery that asks to be merged
- **WHEN** the board tab, the bell, the section and `/api/needs-you` count them
- **THEN** they SHALL say the same number, over the same cards

#### Scenario: no outcome from the checks
- **GIVEN** a delivered commit measured three times with no outcome
- **WHEN** the review sweep reads the card
- **THEN** the card SHALL stay in review with one note, also when an earlier sweep had left a question about it

#### Scenario: a restart over idle cards with no declared check
- **GIVEN** three cards in review for more than a day, on a board that declares no check
- **WHEN** the server restarts and the sweep runs more than three times
- **THEN** none of them SHALL move and none SHALL get a note about a missing outcome

> Tests: `server/routes/tasks.review-no-verdict-sweep.test.ts`, `server/routes/tasks-review-sweep.test.ts`, `shared/review-place.test.ts`, `server/services/tasks/review-place.test.ts`, `server/services/tasks/review-counts.test.ts`, `native/server-review/src/checks/sweep.rs`.
