### Requirement: MACHINE-86 - Asking which machine this is writes nothing while the row is fresh

Reading the identity of the local machine SHALL NOT write the database while its
row is `online`, carries the running version and a heartbeat younger than 20 s:
every write is a page the continuous copy ships. An older, offline or
differently versioned row SHALL be written again, so the 30 s heartbeat keeps
moving.

#### Scenario: asked twice in a row
- **GIVEN** a local row just refreshed
- **WHEN** the server asks for the local machine again
- **THEN** the row SHALL NOT be written
