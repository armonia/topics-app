## Purpose

Non-blocking questions an agent pins above its chat (card 468346c5).

## Requirements

### Requirement: OPENQ-01 — A non-blocking question stays pinned until answered or withdrawn

The system SHALL keep a question posed with `ask_open_question` visible above the chat, with its options, without holding the agent's turn, across reloads and server restarts, until the person answers it or the agent withdraws it. Several questions MAY be open together.

#### Scenario: The agent asks and the question persists

- **GIVEN** an agent that posed two open questions on its topic
- **WHEN** the list is read again (reload or restart)
- **THEN** both are returned, in order, with their options and the recommended one

#### Scenario: The answer closes the question

- **GIVEN** an open question
- **WHEN** the person answers it with one click
- **THEN** the answer reaches the agent as a chat message and the question disappears

#### Scenario: The agent withdraws a question

- **GIVEN** an open question the agent no longer needs
- **WHEN** the agent withdraws it
- **THEN** it disappears from the list

### Requirement: OPENQ-02 — Every open question can be answered freely

The system SHALL offer, under the options of every open question, a free text field («Other») whose Enter sends the text as the answer, like an option, and closes the question.

#### Scenario: A free answer reaches the agent

- **GIVEN** an open question
- **WHEN** the person types an answer in the «Other» field and presses Enter
- **THEN** the text reaches the agent as a chat message and the question disappears

### Requirement: OPENQ-03 — An answer names its question and a composer message never answers one

The system SHALL send the answer to an open question as a message that cites the question and its id, and SHALL leave the question open when the person writes ordinary messages in the composer, even while the agent's turn runs.

#### Scenario: Composer messages leave the question open

- **GIVEN** an open question and a running turn
- **WHEN** the person sends two messages from the composer
- **THEN** the question is still open; answering it from the strip closes it and the message cites it

### Requirement: OPENQ-04 — Many open questions are one deck of cards

The system SHALL show open questions as a deck above the composer: only the front card is drawn whole, the others show their edge behind it, and a counter «N of M» with previous and next controls moves through them. The deck SHALL never take more than one card of height, on a phone included.

#### Scenario: Ten questions stay one card

- **GIVEN** ten open questions
- **WHEN** the chat is shown at 390 and at 1440 pixels
- **THEN** one card is whole, the counter reads «1 of 10» and the deck is under half the screen tall

### Requirement: OPENQ-05 — Open questions wait for the person in the bell

The system SHALL list every open question in the bell's «Decide» group with the name of its chat, answerable there with the options and «Other», and an answer from the bell SHALL close the question in its chat.

#### Scenario: Answering from the bell

- **GIVEN** an open question in a chat
- **WHEN** the person answers it from the bell
- **THEN** the chat's strip is empty

### Requirement: OPENQ-12 - A question put to the person names why it is their call

The system SHALL require on `ask_open_question`, and on every question of `ask_user_question`, a `class` among `visual`, `money`, `public`, `people`, `irreversible` and `decision`. A question with no class, with `technical` or with any other word SHALL be refused with a message telling the agent to decide itself or to ask the agent that owns the resource, and SHALL put no panel, pinned question or card comment in front of the person. A question that passes SHALL show its class next to it: in the deck above the composer, in the bell and in the card's thread. The built-in SDK question tool, which has no such field, is unaffected.

#### Scenario: A technical or unclassed question never reaches the person

- **GIVEN** an agent that asks with no class, or with `technical`
- **WHEN** the call reaches the server
- **THEN** it is refused with that message and nothing is pinned or waited on

#### Scenario: A money question is shown with its class

- **GIVEN** an agent that asks with class `money`
- **WHEN** the question is listed for the person
- **THEN** it carries `money`
