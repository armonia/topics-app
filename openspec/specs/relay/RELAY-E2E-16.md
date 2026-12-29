### Requirement: RELAY-E2E-16 — A wire that worked for a while is dialled again at once

When a confirmed wire that lived at least a few seconds is dropped from the far
side, the machine SHALL dial again after the shortest wait, even if no heartbeat
question was answered yet. The waits SHALL still grow for a wire that is dropped
right after its confirmation, and for one the machine closed because it went
silent.

#### Scenario: Drops closer together than the heartbeat
- **GIVEN** a meeting point that drops the wire 8 to 15 seconds after confirming it
- **WHEN** it happens several times in a row
- **THEN** every new wire SHALL be dialled after one second

#### Scenario: A wire that dies at once
- **GIVEN** a meeting point that drops the wire one second after confirming it
- **WHEN** it happens again
- **THEN** the wait SHALL grow
