### Requirement: KANBAN-162 — A note between agents is marked by whoever writes it

An agent comment SHALL be marked `agent_note` unless it carries options, says a person must read it (`for_person` on `comment_task`, `forPerson` on the request), or is the first answer after a person's comment (guests included). Wait notes SHALL be marked. The mark SHALL never be inferred from the text, a marked row SHALL keep `kind='comment'`, and rows without the mark stay in view.

#### Scenario: a verdict
- **GIVEN** an agent posts a plain comment through the session route
- **THEN** the row SHALL be marked and keep `kind='comment'`

#### Scenario: a review that sends the card back
- **GIVEN** a reviewer comments with `for_person`
- **THEN** that comment SHALL NOT be marked, on the session route and on the board route
- **AND** the kickoff SHALL tell writers when to pass `for_person`

#### Scenario: the answer a person is waiting for
- **GIVEN** the last word of the thread is a person's
- **WHEN** an agent comments
- **THEN** that comment SHALL NOT be marked

> Tests: `server/routes/tasks.agent-note.test.ts`.
