### Requirement: KANBAN-REVIEW-CARD-01: A card that asks holds the question and its answers, and nothing else

A card in review that waits for the person SHALL show, in this order: its project, its name and how long it has waited, on one row; what it asks; the answers. On a project's own board, where the project's name says nothing, the row SHALL be the name and the age. How the answers are drawn and given is KANBAN-REVIEW-DECIDE-01. Labels, description, priority, origin and measures SHALL be in the card's own page, one click away; of the evidence, only the pictures one decides by SHALL be on the card. The outcome of a press (a refusal, a queued merge) SHALL still be said on the card. For a card that asks this takes the place of what KANBAN-27, KANBAN-38 and KANBAN-40 put on its face: the last words, the labels and the preview are read in its page.

At most one button SHALL be filled. With the asker's options the buttons SHALL be those options, the recommended one filled. With none they SHALL be «Approve» and «Send back», or «Approve» and «Reply» where there is an open question; the approval is the filled one, except where the normal gesture is to send the work back (red checks, nobody delivered). The word «recommended» SHALL stand beside an answer only where whoever asked recommended it, the same in «For you», in the columns, in the card's page and in a chat: never beside «Approve» or «Send back», filled as the card's own action, nor beside «Try again», which is not filled, because nobody chose for the person. «Send back», «Reply» and «Other» SHALL open a field inside the card with the focus in it; Escape SHALL close it and keep what was written.

The card SHALL have a «…» that opens its own menu: with a pointer it appears under it and on focus, with a finger it is always there, 44 px. The menu SHALL hold every exit that is not a button on the card, «Approve» and «Send back» included.

#### Scenario: a question with options
- **GIVEN** a card whose agent asked a question with two options, one recommended
- **WHEN** it is drawn
- **THEN** it SHALL have those two buttons and «Other», one filled, and «Approve» and «Send back» SHALL be in its menu

#### Scenario: sending back
- **GIVEN** a finished card that asks for approval
- **WHEN** «Send back» is pressed
- **THEN** the field SHALL be open with the focus in it, and Escape SHALL close it

> Tests: `tests/e2e/board-review-parts.spec.ts`, `client/src/components/Board/taskChoices.review.test.ts`.
