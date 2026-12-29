### Requirement: FEEDCOST-03 — An answer that did not change has no body

The project board list and a chat's messages SHALL carry a validator, and a
reader that sends it back SHALL get `304` with no body while the answer is the
same. The channel bridge SHALL remember what it read and send the validator, so
an unchanged thread crosses the socket once.

#### Scenario: the same thread is asked twice
- **GIVEN** a server that answers a thread with an `ETag`, then `304`
- **WHEN** the channel bridge reads the thread twice
- **THEN** the second request SHALL carry `If-None-Match` and the bridge SHALL get the same body both times
