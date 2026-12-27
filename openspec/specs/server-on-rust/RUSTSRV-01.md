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
