### Requirement: KANBAN-ASK-WORKING-01: A card asks while its agent works, and the answer reaches that agent

An agent at work on a card SHALL be able to ask the person without stopping (`ask_open_question`): the question SHALL belong to the card, the card SHALL stay in its column, and the turn SHALL go on. A question on a card SHALL have 2 to 6 options and one recommended; without them the server SHALL refuse it, saying what is missing. The question SHALL stay on the card when its agent changes chat, SHALL be the person's turn in any column, and SHALL ask nobody once the card is closed. A card that asks SHALL NOT land by itself.

In Progress SHALL be in the same two parts as Review while a card in it asks: «Up to you» on top, counting the things asked, then the cards that go on. With nothing asked it SHALL be one list. A card whose turn is stopped on a question in the middle of it SHALL draw that question and its answers the same way. «Up to you» SHALL stand above the open goals at the head of the column, so it is seen without scrolling. A card that asks SHALL draw the question and its answers as KANBAN-REVIEW-DECIDE-01 says, and one line on what the agent is doing meanwhile, read off its turn and never declared by it.

The answer SHALL be written down before anything tries to deliver it, and SHALL stay owed until the agent's chat holds the message that carries it. An agent at work SHALL NOT be cut: the answer SHALL open its next turn. A restart, a turn that dies, a new chat or a delivery made meanwhile SHALL NOT lose it: whatever starts the agent again SHALL carry it, and a work delivered without it SHALL go back to its agent. Until then the card SHALL say that the answer was given and when it will be read. An answer to a question that is no longer open SHALL be refused, and nothing SHALL be written, not even in the thread: of two devices that answer together, the first is kept and the second is told.

An answer its agent read whole on the card during the turn SHALL be delivered: the end of that turn SHALL NOT open another for it. `get_task` SHALL list the owed answers before the thread, and the refusal of a delivery that does not reply to them SHALL list them whole; the proof is that result, stored in the agent's own chat. In doubt the answer SHALL be sent: a reading that failed or was cut in it, one where the runtime cuts a long result, a turn that did not close by itself. Each answer counts by itself. A changed answer («Change») SHALL replace the one on the row and be owed again, whatever was read or delivered before; a message or a node that carries the old one SHALL NOT deliver the new one.

A card at work on a node SHALL show the questions of its agent there, with their pictures, and the answer SHALL go over the run's own channel without stopping it. A node that cannot take it SHALL start the run over with the answer in its brief.

The bell, the board, its sections, the phone's badge and `GET /api/needs-you` SHALL count one list: a thing for each question, one for a card that asks nothing else, never both for the same card.

The recommended answer SHALL be first and green wherever a person answers: the card, the bell, the questions pinned over the composer and the panel of a stopped agent, all from one rule (`client/src/lib/recommendedAnswer.ts`).

#### Scenario: asked and answered at work
- **GIVEN** an agent at work that asks a question with a recommended answer
- **WHEN** the person presses another answer on the card
- **THEN** the turn SHALL go on, the card SHALL say the answer and when it is read, and the agent's next turn SHALL start with it

#### Scenario: read during the turn
- **GIVEN** an answer given while the agent worked
- **WHEN** the agent reads it with `get_task` and delivers
- **THEN** the card SHALL stay in review, with no further turn, also when the server restarts in between

#### Scenario: changed after the reading
- **GIVEN** an answer the agent has read
- **WHEN** the person changes it before the turn ends
- **THEN** the next turn SHALL start with the new answer

#### Scenario: a restart in between
- **GIVEN** an answer given while the agent worked
- **WHEN** the server restarts before the turn ends
- **THEN** the agent SHALL receive the answer when it starts again

#### Scenario: delivered without the answer
- **GIVEN** a card whose agent delivered before the person answered
- **WHEN** the person answers
- **THEN** the card SHALL go back to its agent with the answer

#### Scenario: one number
- **GIVEN** a card with two questions and a finished one
- **WHEN** the person looks at the bell, the board and the phone's badge
- **THEN** each SHALL say 3

> Tests: `server/services/card-questions.test.ts`, `server/routes/tasks.card-questions.test.ts`, `server/routes/needs-you.test.ts`, `client/src/lib/bellGroups.test.ts`, `client/src/lib/recommendedAnswer.test.ts`, `tests/e2e/board-ask-while-working.spec.ts`, `tests/e2e/board-asks-with-answers.spec.ts`.
