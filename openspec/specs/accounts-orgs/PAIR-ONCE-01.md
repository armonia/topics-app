### Requirement: PAIR-ONCE-01 — A pairing request is answered once

An approved pairing request SHALL correspond to one device. A later approval SHALL answer `pairing_expired` and a later denial `pairing_already_approved`.

#### Scenario: Answered again
- **GIVEN** an approved pairing request
- **WHEN** it is approved or denied again
- **THEN** the answer says so and there is still one device
