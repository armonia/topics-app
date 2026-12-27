### Requirement: CHAT-AGENTMSG-05 — The column says who wrote the last line

The preview line of a chat whose last message was written by another session
SHALL name it («From X: …»), on one line, and SHALL NOT mark it as the
person's.

#### Scenario: The last line is another session's
- **GIVEN** a chat whose last row was written by the chat «Design»
- **WHEN** the column draws it
- **THEN** its line SHALL start with «From Design:»
