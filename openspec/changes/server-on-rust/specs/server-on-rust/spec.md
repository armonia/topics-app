## ADDED Requirements

### Requirement: RUSTSRV-01 - One HTTP and WebSocket contract judges both servers

The HTTP and WebSocket contract SHALL run unchanged against any server started
by the command it is given: same tests, same golden values.

The golden values SHALL be recorded against Bun only, and recording SHALL be
refused when another server command is set.

#### Scenario: the server under test is swapped
- **GIVEN** a server command different from the default one
- **WHEN** the contract runs
- **THEN** it SHALL compare that server with the same golden values

#### Scenario: recording against the server being judged
- **GIVEN** a server command different from the default one
- **WHEN** recording of the golden values is asked for
- **THEN** it SHALL be refused

The contract SHALL compare the headers that carry safety (cookies with their
attributes, Content-Security-Policy, Vary) and its result SHALL NOT depend on
the programs installed on the machine or the order of its filesystem.

#### Scenario: a cookie or a policy changes
- **GIVEN** a server that sets the session cookie or a policy differently
- **WHEN** the contract runs
- **THEN** it SHALL turn red

The masking of what changes from run to run SHALL keep what a client would
feel: the form of a date, the unit of a clock. The name of a program installed
on the machine SHALL NOT be compared.

#### Scenario: a difference under the masking
- **GIVEN** a server that drops an exposed header, writes a date in another form
  or sends seconds in place of milliseconds
- **WHEN** the contract runs
- **THEN** it SHALL turn red

#### Scenario: a machine without a Chromium browser
- **GIVEN** golden values recorded where a browser is installed
- **WHEN** the contract runs where none is
- **THEN** the name of the engine SHALL NOT turn it red

#### Scenario: an answer held back in front
- **GIVEN** a front that delivers `/api/chat` only when the turn ends
- **WHEN** the contract runs
- **THEN** it SHALL turn red

### Requirement: RUSTSRV-02 - A server in front never turns a LAN caller into the owner

A caller from the local network that is not paired SHALL be refused, whether it
reaches the server directly or through a server in front of it.

#### Scenario: an unpaired device calls through a front that forwards over loopback
- **GIVEN** a front server that forwards every request from loopback
- **WHEN** an unpaired device on the local network asks for the topics
- **THEN** the contract SHALL turn red

### Requirement: RUSTSRV-03 - The Rust front is off unless asked for, and losing it loses no turn

The Rust server SHALL NOT stand in front of Bun unless the setting or the
environment asks for it, and turning it off SHALL need no new install.

A front that is killed SHALL be replaced, by Bun when Bun started it and by the
next start of the front otherwise, and the turns in flight SHALL complete.

#### Scenario: nothing asked
- **GIVEN** no setting and no environment switch
- **WHEN** the server starts
- **THEN** Bun SHALL listen on the public port itself

#### Scenario: the front is killed in the middle of a turn
- **GIVEN** a turn streaming through the front
- **WHEN** the front process is killed and brought back
- **THEN** the service SHALL answer again and the whole turn SHALL be in the history

When Bun started the front and it never comes up, or keeps dying, Bun SHALL
serve every door the front was holding.

#### Scenario: the front does not stay up
- **GIVEN** the setting on and a front that never starts or dies each time
- **WHEN** the server gives it up
- **THEN** Bun SHALL answer on the public port and on the tunnel ports, and who
  enters from a tunnel SHALL NOT be the owner

The server SHALL report who answers on the public port and why, and the panel
SHALL show it beside the switch.

#### Scenario: the switch is on and Bun is answering
- **GIVEN** the setting on and a front that does not stay up
- **WHEN** the system status is read
- **THEN** it SHALL report that the front was given up, or that it never started

### Requirement: RUSTSRV-04 - The access gate decides the same on both servers

The access gate SHALL exist as a library without network, and it SHALL decide
host, origin, identity, guest, screen and node as the gate of the Bun server
does: the same verdict, refusal body, identity and side effects on every row of
one truth table.

The library SHALL NOT write the database. What the decision has to write SHALL be
returned to its caller, so that each table keeps one writer.

A guest SHALL NOT become a node by the name it gives itself, and a device
already marked as a node SHALL follow the guest rules while it belongs to a guest.

#### Scenario: a rule changes on one side
- **GIVEN** a gate that answers one row of the truth table differently
- **WHEN** the tests of the two sides run
- **THEN** that side SHALL turn red

#### Scenario: a guest that calls itself a Topics server
- **GIVEN** a paired guest
- **WHEN** it calls the run routes of a node with the user agent of a Topics server
- **THEN** it SHALL stay a guest

#### Scenario: a paired server that belongs to a guest
- **GIVEN** a device marked as a node whose person is a guest
- **WHEN** it calls the routes of a node
- **THEN** the guest rules SHALL decide it, on both servers

#### Scenario: a revocation while a socket is open
- **GIVEN** a paired device holding an open socket
- **WHEN** the device is revoked
- **THEN** the socket SHALL be closed and the next request SHALL be refused

#### Scenario: the gate is switched off
- **GIVEN** a front without the gate switched on
- **WHEN** a request arrives
- **THEN** the gate of the Bun server SHALL decide it

#### Scenario: a question of the front asked by a caller
- **GIVEN** a caller going through the front
- **WHEN** it asks what only the front may ask of Bun
- **THEN** it SHALL not be answered with it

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

### Requirement: RUSTSRV-07 - The port reaches main without refused trailers and keeps its own branch

The branch proposed to main SHALL carry the tree of the port without the commit
trailers main refuses, made without rewriting the branch of the port, and in a
repeatable way: the same commits give the same hashes, so later commits of the
port can be merged on top.

#### Scenario: more commits land on the port
- **GIVEN** a clean branch already made from the port
- **WHEN** the clean history is made again after new commits
- **THEN** the old commits SHALL have the same hashes as before

### Requirement: RUSTSRV-08 - A database copy is checked before it changes hands

The check of a database copy SHALL report a failed integrity check, text that is
not UTF-8, and every table or row that differs between two copies, storage class
included. It SHALL print no value and SHALL open the files read only.

#### Scenario: a cell holds bytes that are not UTF-8
- **GIVEN** a copy with one text cell that is not UTF-8
- **WHEN** the check runs
- **THEN** it SHALL name the table and the column and SHALL name no value

#### Scenario: two copies differ only by storage class
- **GIVEN** two copies where one number became text
- **WHEN** they are compared
- **THEN** the check SHALL count the row on both sides

### Requirement: RUSTSRV-09 - The Rust server refuses a checkout newer than its binary

The server without Bun SHALL refuse to start, before it takes its lock or opens
the database, when the checkout holds a migration its binary does not embed, and
SHALL name the files.

#### Scenario: the checkout has one migration more
- **GIVEN** a binary built before a migration of the checkout
- **WHEN** the server without Bun starts there
- **THEN** it SHALL exit with an error naming the file and SHALL NOT open the database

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
