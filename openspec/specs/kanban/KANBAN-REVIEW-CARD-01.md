### Requirement: KANBAN-REVIEW-CARD-01: A card that asks holds the question and its answers, and nothing else

A card in review that waits for the person SHALL show, in this order: its project and how long it has waited, on one row; its name; what it asks; the answers. On a project's own board, where the project's name says nothing, the age SHALL close the row of the name. Labels, description, evidence, priority, origin and measures SHALL be in the card's own page, one click away. The outcome of a press (a refusal, a queued merge) SHALL still be said on the card. For a card that asks this takes the place of what KANBAN-27, KANBAN-38 and KANBAN-40 put on its face: the last words, the labels and the preview are read in its page.

At most one button SHALL be filled. With the asker's options the buttons SHALL be those options, the recommended one filled. With none they SHALL be «Approve» and «Correct», or «Approve» and «Reply» where there is an open question; the approval is the filled one, except where the normal gesture is to send the work back (red checks, nobody delivered). «Correct» and «Reply» SHALL open a field inside the card with the focus in it; Escape SHALL close it and keep what was written.

The card SHALL have a «…» that opens its own menu: with a pointer it appears under it and on focus, with a finger it is always there, 44 px. The menu SHALL hold every exit that is not a button on the card, «Approve» and «Correct» included.

#### Scenario: a question with options
- **GIVEN** a card whose agent asked a question with two options, one recommended
- **WHEN** it is drawn
- **THEN** it SHALL have two buttons, one filled, and «Approve» and «Correct» SHALL be in its menu

#### Scenario: correcting
- **GIVEN** a finished card that asks for approval
- **WHEN** «Correct» is pressed
- **THEN** the field SHALL be open with the focus in it, and Escape SHALL close it

> Tests: `tests/e2e/board-review-parts.spec.ts`, `client/src/components/Board/taskChoices.review.test.ts`.
