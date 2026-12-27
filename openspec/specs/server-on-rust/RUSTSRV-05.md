### Requirement: RUSTSRV-05 - A ported library answers as the Bun code it ports

A library of the Rust server that ports a part of the Bun server SHALL give, for
the same input and the same starting state, what that part gives: the same value
or refusal, and the same writes.

The comparison SHALL run both implementations side by side, so that a change on
the Bun side that the port did not follow turns it red.

#### Scenario: Bun changes a rule the port copies
- **GIVEN** a ported library and the Bun code it ports
- **WHEN** one of the two answers a case differently and their parity test runs
- **THEN** the test SHALL turn red
