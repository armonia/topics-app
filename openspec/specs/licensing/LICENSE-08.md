### Requirement: LICENSE-08 — The webhook timestamp tolerance holds in both directions

A payment webhook whose signed timestamp is farther than the tolerance from the server clock, in the past or in the future, SHALL be refused.

#### Scenario: Timestamp in the future
- **GIVEN** a correctly signed call dated beyond the tolerance ahead of the clock
- **WHEN** it is verified
- **THEN** it is refused as `too_old`
