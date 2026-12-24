### Requirement: CHAT-EMPTY-01 — A turn closed with no text and no tool is recorded as an empty response

A turn that nobody's automation woke and that closes with no text and no tool
call SHALL be recorded as ended in error, naming the empty response. Thinking
alone is not an answer. A woken turn keeps the end its engine reported. On the
turn that carries a sub-agent's results thinking does count: reading them can be
all there is to do. The recorded end stays the one the chat wrote: the engine
SHALL NOT replace it with its own when its loop returns.

#### Scenario: thinking only

- **GIVEN** a turn whose only content is thinking
- **WHEN** it closes
- **THEN** its recorded end is an error that says the response was empty

#### Scenario: the native engine returns after the chat recorded the empty response

- **GIVEN** a chat on the native engine whose model only thinks
- **WHEN** the turn closes
- **THEN** its recorded end is still the empty-response error

#### Scenario: a sub-agent's results read in silence

- **GIVEN** a turn that carries a sub-agent's results and whose only content is thinking
- **WHEN** it closes
- **THEN** it is a finished turn, with no notice
