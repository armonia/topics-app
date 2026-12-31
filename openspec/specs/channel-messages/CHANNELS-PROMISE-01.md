### Requirement: CHANNELS-PROMISE-01 — A delivery time said to the chat becomes the promise's deadline

A promised clock time within the next 24 hours SHALL be the deadline of its
promise, «l'una» and «l'01:00» included. A time of the day already past SHALL
mean tomorrow's when it is said from 18:00 on and went by at least 8 hours
before; any other past time SHALL be no deadline.

#### Scenario: said in the evening for the night or the morning
- **GIVEN** a message sent at 23:49 that delivers «entro le 9:00»
- **WHEN** it is recorded as a promise
- **THEN** its deadline is 9:00 of the next day

#### Scenario: a time just gone
- **GIVEN** a message sent at 23:49 that delivers «entro le 23:30»
- **WHEN** its delivery time is read
- **THEN** there is none
