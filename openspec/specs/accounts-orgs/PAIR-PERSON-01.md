### Requirement: PAIR-PERSON-01 — A device is paired to an existing person

An approval that names a person SHALL name an existing one. A malformed, unknown or removed id SHALL be answered with an error, leaving the request open.

#### Scenario: A person id that does not resolve
- **GIVEN** a pending pairing request
- **WHEN** it is approved with a malformed, unknown or removed person id
- **THEN** it answers an error and the request can still be approved
