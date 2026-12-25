### Requirement: CONN-06 — Adding, removing and renewing a connection are the person's

Adding, removing and renewing a connection, and answering a connection request, SHALL be the person's actions. A request carrying an agent credential, or lacking the interface mark, SHALL be answered 403 with code `person_only` and SHALL change nothing. With a person key registered, or where the installation requires the signature, the person's signature or channel SHALL be needed; with no key registered the interface SHALL be enough. A `person_only` refusal SHALL be shown as a missing signature.

#### Scenario: With a registered key
- **GIVEN** a registered person key
- **WHEN** an unsigned request adds, removes or renews a connection
- **THEN** it answers 403 `person_only`

#### Scenario: With no key registered
- **GIVEN** no registered person key
- **WHEN** the person adds, removes or renews a connection from the interface
- **THEN** the action goes through
