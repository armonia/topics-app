### Requirement: KANBAN-REVIEW-OPTIONS-01: A delivery that asks for a choice carries the choices

A question for a person SHALL be said, beside its `human_ask`, by its asker: in one sentence of at most 90 characters (`human_ask_short`); by what kind of thing it is (`human_ask_kind`: `choice` if not said, `open`, `password`, `phone`, `hands`, `news`); for a choice, by its answers (`human_ask_options`: 2 to 6, one line each, the asker's pick marked) and by what a yes does, at most 140 characters (`human_ask_yes`); and, if wanted, by the key of the questions shown with it (`human_ask_topic`). Nothing of this SHALL be read out of the long text.

The server SHALL refuse an agent's question for a person that lacks what its kind needs, in a delivery or alone, and a comment marked for the person that ends by asking, saying what to send. It SHALL refuse a sentence that holds a card or pull request number, a hash or id, a path beginning with `/` or `~/`, a file with a code extension or a command in backticks, naming the form found and rewriting an example. A date, a version, a site name and «e/o» SHALL NOT be refused. A technical question SHALL NOT be refused: it goes back to an agent. `news` SHALL carry no answers: it has one, «I read it».

The fields SHALL be kept with the question they belong to: a `human_ask` rewritten by anybody SHALL drop them. A card already asking SHALL be fillable through `PUT /api/boards/:projectId/tasks/:taskId/ask-fields`, which names the `human_ask` as read, SHALL refuse when the card asks something else, and SHALL NOT move the card, comment on it, wake its agent, answer or approve; who filled it in SHALL be kept (`humanAskBy`). The card and the task's page SHALL draw the answers as the answers of that question, the recommended one first, and an answer that names one of the card's own actions SHALL run it. The instructions an agent delivers with SHALL ask for all of it.

A question asked in a chat (`ask_open_question`, `ask_user_question`) SHALL NOT be refused for its length. It SHALL be refused when it holds one of the forms above. `ask_open_question` SHALL take `short` and `yes` with the same limits as a card's, and SHALL NOT require them: without `short` the question is shown whole.

A filled answer is the asker's own pick and nothing else: it SHALL be read from the answers it sent (the one marked), never from the wording of its question. A question without its own answers SHALL offer «Approve» and «Reply» with neither filled.

#### Scenario: a choice on the card
- **GIVEN** a delivery asking «merge without the check, or fix the payment first?» with those two answers
- **WHEN** the person looks at the card
- **THEN** both SHALL be buttons, the recommended one first, and pressing one SHALL send its words back to the agent

#### Scenario: a choice asked without answers
- **GIVEN** a card asking «which address do I close?» with no options
- **WHEN** the card is drawn
- **THEN** neither «Approve» nor «Reply» SHALL be filled

> Tests: `server/services/tasks.ask-fields.test.ts`, `server/routes/open-questions.test.ts`, `server/routes/permission.ask-class.test.ts`, `client/src/components/Board/cardAsk.test.ts`, `tests/e2e/board-asks-with-answers.spec.ts`.
