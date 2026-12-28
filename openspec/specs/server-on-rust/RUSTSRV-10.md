### Requirement: RUSTSRV-10 - A sentinel replaces the server when a threshold is passed

While the server without Bun runs under the production supervisor, a process of
its own SHALL replace it (the previous Rust program, or Bun with none:
RUSTSRV-13), keep the reason and stop it when:
`healthz?query=1` is not 200 three times in a row, ten seconds apart; the server
says three different routes are not ported within the first hour of the switch;
its memory stays above 1400 MB, or its CPU above 100% of a core, for 30 minutes;
`PRAGMA integrity_check` is not `ok`; or the process ends twice in an hour
without having been asked.

A server that still answers SHALL be asked to stop once nothing is in flight. A
server that does not answer, or whose database is broken, SHALL be stopped at
once, with a kill when it ignores the request. The database copy SHALL NOT be
restored by the sentinel.

#### Scenario: the server hangs
- **GIVEN** a Rust server that stops answering and ignores the request to stop
- **WHEN** three probes in a row get no answer
- **THEN** the server SHALL be replaced and the process SHALL be killed

A cross-origin preflight SHALL be answered as Bun answers it on every route, and
an `OPTIONS` request SHALL NOT count as a route not ported.

Only a route Bun serves SHALL count as not ported. The list of those routes SHALL
be generated from Bun's routers. What the reader of the routers cannot read in
full SHALL stay in the list in its widest form: the whole prefix of an address
taken to pieces, any method where the methods are not named. An address it cannot
read at all SHALL stop the generation. An address Bun does not know either SHALL get
the 404 of Bun and SHALL leave nothing for the sentinel to count.

#### Scenario: an agent asks for addresses nobody ever served
- **WHEN** three made-up `/api/` addresses are asked for
- **THEN** each SHALL get a 404, and the sentinel SHALL have nothing to count

#### Scenario: a route of Bun is left behind
- **WHEN** a request reaches a route Bun serves and no area of the Rust server claims
- **THEN** the server SHALL say it, and the sentinel SHALL count it

A server the boot check found healthy SHALL NOT get the boot window a second
time: three failed probes in a row count from the sentinel's first one. A server
never found healthy SHALL keep the whole window.

#### Scenario: a page asks before calling
- **WHEN** an `OPTIONS` request reaches a route, from the desktop shell or from another origin
- **THEN** the answer SHALL be the one of Bun, and the sentinel SHALL have nothing to count

#### Scenario: the server hangs right after it was found healthy
- **GIVEN** a Rust server the boot check has just found healthy
- **WHEN** it answers none of the sentinel's first three probes
- **THEN** the server SHALL be replaced without waiting for the boot window

Work that waits (a sub-agent for its turn, a write, a command) SHALL NOT keep
the async threads of the Rust server: `healthz` SHALL answer while it waits. When
those threads give no sign of life for 15 seconds, a thread outside them SHALL
write on stderr how many tasks are alive and which blocking work is open, where
it began and since when.

#### Scenario: sub-agents wait for each other
- **GIVEN** a sub-agent that holds the turn of the sub-agents and waits
- **WHEN** as many others as the async threads ask for that turn
- **THEN** the server SHALL still run every other task

#### Scenario: the server stops answering
- **WHEN** all the async threads are taken for more than 15 seconds
- **THEN** stderr SHALL name the blocking work that is open
