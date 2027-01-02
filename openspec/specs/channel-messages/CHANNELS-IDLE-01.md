### Requirement: CHANNELS-IDLE-01 — At rest the service does not read its archive over and over

The lookups the idle loops repeat, for every thread and every few seconds, SHALL go through an index. None of them MAY
scan a table that grows with the history of the messages.

#### Scenario: the lookups repeated for every thread
- **GIVEN** the database as the service opens it
- **WHEN** the query plan of each repeated lookup is asked
- **THEN** every one searches an index, and none scans a whole table
