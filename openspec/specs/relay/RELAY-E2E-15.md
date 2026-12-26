### Requirement: RELAY-E2E-15 — A dropped machine wire never leaves a request waiting for its deadline

When the wire to the machine drops, every request in flight on the bridge SHALL
fail or be sent again at once, on a close event as on an error event.

A ranged `GET` reads a file, so it SHALL be sent a second time, at most once,
and SHALL wait a few seconds for the machine to reconnect. It SHALL also be sent
again when the machine stays completely silent while it waits, because a moved
or reset object can lose its sockets without being told.

Every other request SHALL fail at once and SHALL NOT be sent twice.

#### Scenario: The wire drops during a sliced download
- **GIVEN** a file being downloaded through the bridge in ranges
- **WHEN** the machine wire drops and the machine reconnects
- **THEN** every slice SHALL answer 206 with its own bytes
- **AND** none SHALL wait for the request deadline

#### Scenario: A request with side effects
- **GIVEN** a `POST` in flight
- **WHEN** the machine wire drops
- **THEN** the response SHALL be a 502 at once
- **AND** the machine SHALL have received it only once
