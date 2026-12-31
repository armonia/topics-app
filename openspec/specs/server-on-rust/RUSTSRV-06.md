### Requirement: RUSTSRV-06 - A program that fails gives way to the previous one

The production supervisor SHALL start the Rust server and no other.

Every server it starts SHALL be checked for health: it must answer its health
route with a readable database and a whole app bundle, serve the routes the app
cannot live without, and keep doing so for its first minute. It SHALL be healthy
within 120 seconds, or within 10 minutes while it is still writing the database.

When a program does not, the program of the previous version SHALL run without
anybody acting, and the reason SHALL be kept and said. It SHALL start on the
folder it was healthy on. A program that crashes, or that stops answering, SHALL
be replaced within 60 seconds.

With no previous program on the machine, the same one SHALL be started again, at
most five times in ten minutes; past that the supervisor SHALL wait, and SHALL
say so.

What the supervisor says SHALL also reach the bell of the app and the phones,
through the next server that answers. With no server answering it waits.

In release mode, when the previous program starts on the folder of its own
release, `current` SHALL go back to it, and `release.sh` SHALL NOT switch on a
release whose program was given up on.

#### Scenario: the program does not come up
- **GIVEN** a previous program on the machine
- **WHEN** the new one ends or is not healthy in time
- **THEN** the previous one SHALL be started

#### Scenario: the program stops answering in its first minute
- **GIVEN** a server that answered healthy once
- **WHEN** its health check then fails three times in a row
- **THEN** it SHALL be stopped and the previous program started

#### Scenario: the release goes back with its program
- **GIVEN** release mode, and a new release whose program fails
- **WHEN** the previous program takes over
- **THEN** `current` SHALL point at the folder it runs on
- **AND** `release.sh switch` SHALL refuse the release that was left

#### Scenario: there is nothing to go back to
- **GIVEN** no previous program
- **WHEN** the running one keeps failing
- **THEN** it SHALL be started again five times at most, and the supervisor SHALL
  say that it waits

#### Scenario: the person goes back
- **GIVEN** a server running and a previous program
- **WHEN** `server:previous` is run
- **THEN** the server SHALL stop once nothing is in flight, at once with `--now`,
  and the previous program SHALL answer
