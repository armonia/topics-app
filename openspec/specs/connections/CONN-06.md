### Requirement: CONN-06 - Only the person adds, removes or renews a connection

A connection holds commands that the server runs. `POST /api/connections`, `DELETE /api/connections/:id` and `POST /api/connections/:id/renew` SHALL be reserved to the person, as the answer to a connection request is (CONN-05): without the person's signature or channel they SHALL get 403 `person_only`, and no command SHALL be stored or run. The interface SHALL mark adding and renewing as the person's gesture, so the signature is asked for.

#### Scenario: An agent writes a command
- **GIVEN** a request carrying an agent credential, no mark, or the interface mark unsigned while a key is registered
- **WHEN** it adds, removes or renews a connection
- **THEN** it SHALL get 403 `person_only`, the registry SHALL NOT change and nothing SHALL run

#### Scenario: The person
- **WHEN** the person's signed request adds, removes or renews a connection
- **THEN** it SHALL be carried out
