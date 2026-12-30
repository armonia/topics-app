### Requirement: CHANNELS-TURN-READ-01 — A heavy reply is not read as empty by the turn engine

The turn engine SHALL read a Topics reply also when it is heavier than 10 MB,
and SHALL report a successful reply whose body cannot be read as an error, never
as an empty one.

#### Scenario: a chat whose last messages weigh 13 MB
- **GIVEN** a Topics reply of 13 MB
- **WHEN** the engine reads it
- **THEN** it gets the messages

#### Scenario: a reply cut in the middle
- **GIVEN** a successful reply whose body is not valid JSON
- **WHEN** the engine reads it
- **THEN** the call fails and the log names the address
