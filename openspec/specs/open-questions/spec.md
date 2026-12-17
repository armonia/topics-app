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
