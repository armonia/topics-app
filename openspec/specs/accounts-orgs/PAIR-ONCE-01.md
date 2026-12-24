### Requirement: PAIR-ONCE-01 — A pairing request is approved once

A pairing request SHALL create at most one device, however many times it is approved.

#### Scenario: Approved twice
- **GIVEN** a pending pairing request
- **WHEN** it is approved twice, even concurrently
- **THEN** one approval succeeds, the other answers `pairing_expired`, and one device exists
