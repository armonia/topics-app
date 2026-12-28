### Requirement: RUSTSRV-10 - A sentinel brings Bun back when a threshold is passed

While the server without Bun runs under the production supervisor, a process of
its own SHALL select Bun again, keep the reason and stop the Rust server when:
`healthz?query=1` is not 200 three times in a row, ten seconds apart; the server
says three different routes are not ported within the first hour of the switch;
its memory stays above 956 MB, or its CPU above 37% of a core, for 30 minutes;
`PRAGMA integrity_check` is not `ok`; or the process ends twice in an hour
without having been asked.

A server that still answers SHALL be asked to stop once nothing is in flight. A
server that does not answer, or whose database is broken, SHALL be stopped at
once, with a kill when it ignores the request. The database copy SHALL NOT be
restored by the sentinel.

#### Scenario: the server hangs
- **GIVEN** a Rust server that stops answering and ignores the request to stop
- **WHEN** three probes in a row get no answer
- **THEN** Bun SHALL be selected and the process SHALL be killed

A cross-origin preflight SHALL be answered as Bun answers it on every route, and
an `OPTIONS` request SHALL NOT count as a route not ported.

A server the boot check found healthy SHALL NOT get the boot window a second
time: three failed probes in a row count from the sentinel's first one. A server
never found healthy SHALL keep the whole window.

#### Scenario: a page asks before calling
- **WHEN** an `OPTIONS` request reaches a route, from the desktop shell or from another origin
- **THEN** the answer SHALL be the one of Bun, and the sentinel SHALL have nothing to count

#### Scenario: the server hangs right after it was found healthy
- **GIVEN** a Rust server the boot check has just found healthy
- **WHEN** it answers none of the sentinel's first three probes
- **THEN** Bun SHALL be selected without waiting for the boot window
