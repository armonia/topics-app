### Requirement: KANBAN-REVIEW-OPTIONS-01: A delivery that asks for a choice carries the choices

A delivery SHALL be able to send, with its `human_ask`, the answers that question takes (`human_ask_options`): 2 to 6, one line each, the asker's pick marked. The server SHALL refuse options sent without a question, fewer than two, more than six or a line past 200 characters, saying what is wrong. The options SHALL be kept with the question they belong to: a `human_ask` rewritten by anybody SHALL drop them. The card and the task's page SHALL draw them as the answers of that question, the recommended one first, and an answer that names one of the card's own actions SHALL run it. The instructions an agent delivers with SHALL ask for them when the question is a choice.

The server SHALL refuse an agent's question for a person that comes with nothing to press, saying how to send the answers: a `human_ask` that is a person's (`askNeedsPerson`), in a delivery or alone, and a comment marked for the person that ends by asking. It SHALL take it when it is declared one only free words answer (`human_ask_open`, `open_question`). A technical question SHALL NOT be refused: it goes back to an agent.

A filled answer is the asker's own pick and nothing else: it SHALL be read from the answers it sent (the one marked), never from the wording of its question. A question without its own answers SHALL offer «Approve» and «Reply» with neither filled.

#### Scenario: a choice on the card
- **GIVEN** a delivery asking «merge without the check, or fix the payment first?» with those two answers
- **WHEN** the person looks at the card
- **THEN** both SHALL be buttons, the recommended one first, and pressing one SHALL send its words back to the agent

#### Scenario: a choice asked without answers
- **GIVEN** a card asking «which address do I close?» with no options
- **WHEN** the card is drawn
- **THEN** neither «Approve» nor «Reply» SHALL be filled

> Tests: `server/services/tasks.ask-options.test.ts`, `client/src/components/Board/cardAsk.test.ts`, `tests/e2e/board-asks-with-answers.spec.ts`.
