### Requirement: RUSTSRV-34 - The chat daemon of an earlier version leaves with its last session

The Claude Code chat daemon of an earlier version, adopted by the server after an
update, SHALL be left running while it runs a session. Once it has had no live
session for 45 seconds the server SHALL close it and start its own daemon in its
place: at most two minutes after its last session it SHALL be gone. The server
SHALL NOT close its own daemon this way. Nothing SHALL reach the leaving daemon
once the server decided to close it.

#### Scenario: a session is running through the update
- **WHEN** the earlier daemon runs a session
- **THEN** it SHALL stay, and the session with it

#### Scenario: the last session ends
- **WHEN** the earlier daemon has had no live session for 45 seconds
- **THEN** the server SHALL close it and connect to its own

#### Scenario: our own daemon
- **WHEN** the daemon on the socket names itself as ours
- **THEN** the server SHALL NOT close it
