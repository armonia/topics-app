### Requirement: LOOPLAG-06 - A `ps` that does not answer SHALL NOT hold the event loop

The process-table snapshot SHALL have its own deadline, kill only its own child, run one at a time, and never await its pipe past the deadline.

#### Scenario: a ps that never answers
- **GIVEN** a process table command that never answers
- **THEN** the call SHALL return within its deadline and the loop SHALL not stand still more than 100 ms

#### Scenario: thousands of live process groups
- **GIVEN** thousands of process groups tracked by the bounded spawner
- **THEN** one prune pass SHALL check at most one batch of them, and later passes SHALL reach the others
