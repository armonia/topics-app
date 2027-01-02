### Requirement: KANBAN-REVIEW-DECIDE-01: A card that is up to the person is enough by itself to answer it

A card in the first part of Review SHALL be answered, approved or sent back without opening its page. It SHALL show, in this order: one small row with its project, its name and how long it has waited; the whole question; every answer, the recommended one first and filled. An answer SHALL show its explanation only when it has one. The pictures of the answers SHALL stand above their buttons, and the proof of a finished work beside its text; touching one SHALL enlarge it over the board, with the answers under it. Nothing SHALL be cut: a long question, name or answer wraps.

An answer of the asker that names one of the card's own actions SHALL run that action. «Other» SHALL open a field in place, with a draft of its own for each card and each question. A card with more questions SHALL ask them one at a time, saying which one of how many, SHALL let the person go back, and SHALL send the answers together after the last.

A finished work SHALL say what it changes, and offer «Approve» and «Send back»; «Send back» SHALL open the field in place of the buttons, and its words SHALL reach the server in the `comment` of the review route. A card the launch ceiling stopped SHALL ask whether to try again or to close it, and SHALL do either.

An answer to an agent stopped on its question SHALL reach the turn that waits for it, each answer under its own question, and SHALL NOT be queued behind that turn; a send-back by anyone but the person SHALL NOT count as one.

After an answer the card SHALL say what was chosen and SHALL keep its place and its height for some seconds, so the next card does not slide under the finger; the count SHALL not include it, and the column SHALL keep the order it had. Nothing SHALL open by itself over the answers of another card. «Change» SHALL bring the answers back, and another answer SHALL tell the agent both. What cannot be undone (an approval, a closing, a question about money, the public, people or something irreversible) SHALL leave only after 5 seconds, with «Undo»: closing or reloading the board in those seconds, or a card that changed meanwhile, means nothing leaves and the card is as it was. An answer that is refused SHALL put the card back with the reason and the text that was written.

The keys SHALL be the ones of the shared rule (`client/src/lib/answerKeys.ts`), over the card that has the focus: arrows, 1 to 9, Enter for the recommended one, Cmd+Enter for what cannot be undone. Their signs SHALL show on that card alone and SHALL not move anything.

A press SHALL act on the command it came down on, or on nothing: when a card moves under the pointer before it lifts, or the next question takes the place of the one on screen, the card's page SHALL NOT open and no other answer SHALL be given.

When cards at work ask too, the foot of the first part SHALL say how many and lead there.

#### Scenario: an answer
- **GIVEN** a card whose agent asked a question with a recommended answer
- **WHEN** the person presses another answer
- **THEN** that answer SHALL reach the thread, the card SHALL say it in place with «Change», and its page SHALL not have been opened

#### Scenario: two questions
- **GIVEN** an agent that asked two questions at once
- **WHEN** the person answers the first
- **THEN** nothing SHALL be sent, and the second SHALL be asked in the same place
- **WHEN** the person answers the second
- **THEN** both answers SHALL reach the agent together, each under its question

#### Scenario: an approval taken back
- **GIVEN** a finished card
- **WHEN** the person approves it and presses «Undo» within 5 seconds, or reloads the page
- **THEN** nothing SHALL have been sent and the card SHALL ask again

#### Scenario: the column moves under a press
- **GIVEN** a card with its answers
- **WHEN** the person presses an answer, the column moves, and the pointer lifts on the card or on another command
- **THEN** nothing SHALL be answered and the card's page SHALL stay closed

#### Scenario: sent back with words
- **GIVEN** a finished card
- **WHEN** the person presses «Send back», writes and sends
- **THEN** the words SHALL be a comment of the thread and the work SHALL start again

> Tests: `client/src/components/Board/cardAsk.test.ts`, `client/src/state/cardDecisions.test.ts`, `server/services/board-ask-routing.test.ts`, `server/routes/tasks.card-answer.test.ts`, `tests/e2e/board-decide-on-card.spec.ts`.
