### Requirement: TERM-BRIDGE-AGE-01 — The Panel Says Which Terminal Bridge Answers And Since When

The bridge outlives the server, so an old one can go on answering after an
update. Once connected, the server SHALL ask the system who holds the bridge's
socket and SHALL report its pid, which implementation it is and when it started;
what it cannot tell SHALL stay unknown, and the connection SHALL NOT wait for it.

#### Scenario: a bridge older than the server
- **GIVEN** a bridge started before this server, holding the socket
- **WHEN** the server connects to it
- **THEN** the panel SHALL show since when that process runs, not since when the server does
