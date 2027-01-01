### Requirement: RUNTIME-28 — An ack given up on says how long the server itself was stuck

When the server gives up waiting for the ai-bridge and its own timers woke up late during that wait, the failure SHALL carry the total time the server was stuck, next to the reason. A wait with no late wake-up SHALL keep the message it had. The failure is what the chat stores, and it outlives the rotated server log: without the figure a stuck server cannot be told from a slow daemon.

#### Scenario: the server stalls while it waits for an ack
- **GIVEN** a request sent to the ai-bridge and not yet answered
- **WHEN** the server stalls past the cap of the wait
- **THEN** the failure SHALL name the cap and the seconds the server was stuck
