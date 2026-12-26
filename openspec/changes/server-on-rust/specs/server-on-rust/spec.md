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

### Requirement: RUSTSRV-05 - The server without Bun answers the app's readings as Bun does

The server started without Bun SHALL answer the system, usage and dispatch
readings with the status and the fields Bun answers, and SHALL answer 404 for a
path that neither server serves.

#### Scenario: a reading the app asks for at every screen
- **GIVEN** the server started without Bun
- **WHEN** the app reads the system status, the quota rate or the memory queue
- **THEN** the answer SHALL be 200 with the fields Bun sends

#### Scenario: a path nobody serves
- **WHEN** a caller asks for a path that Bun does not serve
- **THEN** the server SHALL answer 404 and not 501

#### Scenario: a chat renamed by a person
- **GIVEN** a chat whose name the app chose
- **WHEN** a person renames it and a proposed name arrives later
- **THEN** the person's name SHALL stay and the mark of a chosen name SHALL be gone
