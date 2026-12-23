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
