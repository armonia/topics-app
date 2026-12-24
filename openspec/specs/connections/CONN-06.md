### Requirement: CONN-06 — Only the person adds, removes or renews a connection

The check and renewal commands of a connection are run by the server, so adding, removing and renewing one SHALL be reserved to the person: without the person's signature or channel the answer SHALL be 403 with code `person_only`, and the registry SHALL stay unchanged. The interface SHALL mark adding and renewing as the person's gesture.

#### Scenario: An agent adds a connection
- **GIVEN** a registered person key
- **WHEN** a request with an agent's token, or the interface mark alone, adds, removes or renews a connection
- **THEN** it answers 403 `person_only` and no command runs
