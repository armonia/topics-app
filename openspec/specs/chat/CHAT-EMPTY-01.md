### Requirement: CHAT-EMPTY-01 — A turn closed with no text and no tool is recorded as an empty response

A turn that nobody's automation woke and that closes with no text and no tool
call SHALL be recorded as ended in error, naming the empty response. Thinking
alone is not an answer. A woken turn keeps the end its engine reported.

#### Scenario: thinking only

- **GIVEN** a turn whose only content is thinking
- **WHEN** it closes
- **THEN** its recorded end is an error that says the response was empty
