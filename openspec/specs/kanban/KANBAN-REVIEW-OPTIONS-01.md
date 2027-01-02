### Requirement: KANBAN-REVIEW-OPTIONS-01: A delivery that asks for a choice carries the choices

A question for a person SHALL be said, beside its `human_ask`, by its asker: in one sentence of at most 90 characters (`human_ask_short`); by what kind of thing it is (`human_ask_kind`: `choice` if not said, `open`, `password`, `phone`, `hands`, `news`); for a choice, by its answers (`human_ask_options`: 2 to 6, one line each, the asker's pick marked) and by what a yes does, at most 140 characters (`human_ask_yes`); and, if wanted, by the key of the questions shown with it (`human_ask_topic`). Nothing of this SHALL be read out of the long text.

The server SHALL refuse an agent's question for a person that lacks what its kind needs, in a delivery or alone, and a comment marked for the person that asks in its last paragraph or carries any of these fields, saying what to send; words in the text («answer merge») SHALL NOT stand for the answers. It SHALL refuse a sentence that holds a card or pull request number, a hash or id, a path beginning with `/` or `~/`, a file with a code extension or a command in backticks, naming the form found and rewriting an example. A date, a version, a site name, a web address and «e/o» SHALL NOT be refused: an address is neither a file nor a path, whatever its domain ends in, and in a chat nothing it holds is refused. A technical question SHALL NOT be refused: it goes back to an agent. `news` SHALL carry no answers: it has one, «I read it».

It SHALL refuse a question for a person by its shape, never by its sense: a `choice` or an `open` whose one sentence does not end with «?»; one whose text says there is nothing to decide, in the words declared for each language, which is `news`; a one sentence that asks more than one thing or is more than one sentence; a long text with more than one question. A «?» or a full stop inside quotes, in an address or in a number («55.000», «3.0») SHALL NOT count. A refusal SHALL carry all its reasons at once, each with how to rewrite it, in the asker's own words where they hold a sentence that stands.

The fields SHALL be kept with the question they belong to: a `human_ask` rewritten by anybody SHALL drop them. A card already asking SHALL be fillable through `PUT /api/boards/:projectId/tasks/:taskId/ask-fields`, which names the `human_ask` as read, SHALL refuse when the card asks something else, and SHALL NOT move the card, comment on it, wake its agent, answer or approve; who filled it in SHALL be kept (`humanAskBy`). The card and the task's page SHALL draw the answers as the answers of that question, the recommended one first, and an answer that names one of the card's own actions SHALL run it. The instructions an agent delivers with SHALL ask for all of it.

A question asked in a chat (`ask_open_question`, `ask_user_question`) SHALL NOT be refused for its length. It SHALL be refused when it holds one of the forms above, asks nothing or more than one thing, or says there is nothing to decide, and `ask_user_question` also without at least two answers. `ask_open_question` SHALL take `short` and `yes` with the same limits as a card's, and SHALL NOT require them in a chat, where the question is shown whole. On a card its row shows one sentence: a question asked there SHALL be refused, while its asker is still in its turn, when it does not open with a question that can be read by itself (HOLD-31), unless `ask_open_question` carries its `short`. The refusal SHALL say what to send, and that SHALL be accepted. One of class `money` or `irreversible` SHALL NOT be refused for this, and a question already in the thread of the card SHALL NOT be taken back.

A question SHALL be refused ONCE in all, whatever is wrong with it and whichever rule says so, at every door: `ask_user_question`, `ask_open_question`, a comment, a delivery, a write of `human_ask`. Asked again within the hour by the same agent on the same card, or in the same chat when it works on none, in the same words or others, and after a restart too, it SHALL be taken as it is, `money` and `irreversible` included: on a card it waits to be rewritten when its row would not say what is asked (HOLD-31), in a chat it is shown. The fields a person could not be shown SHALL be left out of it, and one that comes without answers SHALL be kept in the thread of its card as a question, so that the card waits for the person, and answered in free words. On a card no question is refused every time: a delivery that only says «look at the photos» is a request, and an agent with an older tool has to be able to deliver it. Only in a chat, where it goes in the reply, a text that asks nothing SHALL be refused every time: no sentence of it ends with «?» and no answer comes with it. A text with its answers ready (two or more) SHALL NOT be refused for having no «?»: the answers say what is asked. One that says there is nothing to decide SHALL be refused once like any other when it asks or comes with answers. The refusal SHALL NOT say that the next one passes; when it cannot be remembered the question SHALL pass. The missing or technical class of a question asked in a chat is another rule, and refuses every time.

A comment whose answers hold an order the server carries out itself (the approval of a plan, «Landa su main», «Landa e pubblica», the four answers about the steps nobody works on) is a plan or a delivery, not a question to read in a list: it SHALL NOT be refused by any of these rules, whether the agent or the board writes it. The order SHALL be told by the same comparison that runs it: an answer that only resembles one leaves the question filtered.

A filled answer is the asker's own pick and nothing else: it SHALL be read from the answers it sent (the one marked), never from the wording of its question. A question without its own answers SHALL offer «Approve» and «Reply» with neither filled.

#### Scenario: a choice on the card
- **GIVEN** a delivery asking «merge without the check, or fix the payment first?» with those two answers
- **WHEN** the person looks at the card
- **THEN** both SHALL be buttons, the recommended one first, and pressing one SHALL send its words back to the agent

#### Scenario: news dressed as a choice
- **GIVEN** a delivery whose question is «Read the five lines; there is nothing to decide.», sent as a choice with two answers
- **WHEN** the agent delivers
- **THEN** it SHALL be refused once, saying it asks nothing and is `news`, with the sentence to send

#### Scenario: an agent that cannot say it better
- **GIVEN** a delivery that asks two things at once, already refused for it a moment ago
- **WHEN** the agent delivers the same question again, even after a restart
- **THEN** it SHALL be taken, and the card SHALL stand among those to be rewritten

#### Scenario: a plan to approve
- **GIVEN** a card that plans first, whose agent comments its plan with «Approva il piano» and «Da rivedere»
- **WHEN** the comment arrives
- **THEN** it SHALL be taken at once, and the card SHALL stand among the person's, never among those to be rewritten

#### Scenario: a choice asked without answers
- **GIVEN** a card asking «which address do I close?» with no options
- **WHEN** the card is drawn
- **THEN** neither «Approve» nor «Reply» SHALL be filled

> Tests: `native/server-app/src/wire/attention/ask_once_tests.rs`, `native/server-tasks/src/service/ask_once.rs`, `native/server-tasks/src/service/ask_fields.rs`, `native/server-shared/src/shared/ask_shape.rs`, `native/server-chat-api/src/approvals/tests.rs`, `native/server-tasks/src/service/write_tests.rs`, `client/src/components/Board/cardAsk.test.ts`, `tests/e2e/board-asks-with-answers.spec.ts`.
