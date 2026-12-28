### Requirement: RUSTSRV-06 - One command switches to the server without Bun, one brings Bun back

The production supervisor SHALL start the Bun server unless the Rust server
without Bun was selected, and SHALL offer one command that selects it and one
that selects Bun again.

A Rust server that the supervisor starts SHALL be checked for health: it must
answer its health route with a readable database and a whole app bundle, serve
the routes the app cannot live without, and keep doing so for its first minute.
When it does not, Bun SHALL be selected again without anybody acting, and the
reason SHALL be kept.

The database SHALL be copied before the Rust server opens it.

#### Scenario: nothing was selected
- **GIVEN** a machine where the switch was never used
- **WHEN** the supervisor starts the server
- **THEN** it SHALL start the Bun server

#### Scenario: the Rust server does not come up
- **GIVEN** the Rust server selected
- **WHEN** it ends or is not healthy in time
- **THEN** Bun SHALL be selected again and started

#### Scenario: the Rust server stops answering in its first minute
- **GIVEN** a Rust server that answered healthy once
- **WHEN** its health check then fails three times in a row
- **THEN** Bun SHALL be selected again and started

#### Scenario: the person goes back
- **GIVEN** the Rust server running
- **WHEN** the command that selects Bun is run
- **THEN** the Rust server SHALL stop once nothing is in flight, at once with
  `--now` or when it does not answer, and the Bun server SHALL answer
