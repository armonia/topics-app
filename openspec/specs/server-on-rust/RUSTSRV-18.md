### Requirement: RUSTSRV-18 - The primary moves to a paired machine without the Bun server

The primary switch SHALL work on the Rust server as on the Bun one: drain and
park the work in flight, refuse every write from before the copy is made, ship
and commit the bundle, wait for the new machine to confirm the restore, then
retire this server. An explicit refusal or a failed restore SHALL leave this
server the primary. A commit or a confirmation that never comes SHALL leave it
fenced across restarts, no longer the primary, until a person reclaims it. The
receiving server SHALL verify a committed bundle and restart itself to restore
it before the database is opened.

#### Scenario: The switch goes through
- **GIVEN** a primary with a scheduled run in flight and a paired node
- **WHEN** the switch to the node is asked
- **THEN** the run is parked, a write made while the files ship is refused, the node verifies the bundle
- **AND** this server restarts with its database set aside and refuses writes

#### Scenario: The new machine does not answer
- **GIVEN** a node that never answers the commit, or never confirms the restore
- **WHEN** the switch to it is asked
- **THEN** the outcome is uncertain and writes are refused, after a restart too
- **AND** a reclaim makes this server the primary again at a higher epoch

#### Scenario: The restore fails on the new machine
- **GIVEN** a node that accepts the commit and reports a failed restore
- **WHEN** the switch to it is asked
- **THEN** the node is told to drop the copy and this server stays the primary and writes

#### Scenario: A node receives the primary
- **GIVEN** a node whose channel is held by the sending primary
- **WHEN** a verified bundle is committed
- **THEN** the node restarts, restores it and confirms it is the primary
