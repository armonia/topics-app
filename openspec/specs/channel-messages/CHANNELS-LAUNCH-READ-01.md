### Requirement: CHANNELS-LAUNCH-READ-01 — A heavy chat is still read for the jobs it launched

The channels service SHALL read the messages of a Topics chat also when the
reply is heavier than 10 MB, so the jobs launched by a turn of a long chat
still enter the register.

#### Scenario: a chat whose last 100 messages weigh 13 MB
- **GIVEN** a chat whose message reply is 13 MB
- **WHEN** the service reads it
- **THEN** it gets the messages instead of an unreadable reply
