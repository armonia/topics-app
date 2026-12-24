### Requirement: PAIR-PERSON-01 — A device is never paired to a person that does not exist

An approval naming an unknown or deleted person SHALL be refused, creating no device and leaving the request open.

#### Scenario: Unknown person
- **GIVEN** a pending pairing request
- **WHEN** it is approved for a person id that does not exist or was deleted
- **THEN** it is refused, no device exists and the request can still be approved
