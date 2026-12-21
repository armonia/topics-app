### Requirement: LOOPLAG-05 - A stall at high load SHALL leave a snapshot of the process groups

When a `[LAG]` line carries a load1 above 24 the server SHALL write ONE `[LOAD-TOP]` line with the top 10 groups of processes (base command, count, total CPU, owner: the session whose CLI is an ancestor, the server, or other), taken with a single async `ps`, at most one every 5 minutes. The daily check SHALL put the `[LOAD-TOP]` lines of the period in the `load:overload` card.

#### Scenario: load1 at 300
- **GIVEN** repeated stall lines with load1 300
- **THEN** one `[LOAD-TOP]` line SHALL be written per 5 minutes, none at load1 24 or below
