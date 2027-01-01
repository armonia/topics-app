### Requirement: PERF-REATTACH-01 — A turn taken back after a restart is read once and shown without copies

The server SHALL read the row of a turn it takes back once, at the first event
of the turn, whatever the number of events that follow. The timeline that row
writes and windows show SHALL be one and the same in memory, and a window that
connects SHALL NOT be charged a copy of the outputs it is not sent.

On 1/1/2027, after a restart with nineteen turns in flight, the row was read
again at every event and copied for each of seven windows: for two minutes the
server used one to four and a half cores, and its memory touched 2.5 GB.

The copy of a conversation made to send a turn to its host SHALL be freed once
sent, not at the end of the turn.

#### Scenario: a long turn taken back
- **GIVEN** a turn whose row holds twenty thousand tool calls, taken back after a restart
- **WHEN** sixty events arrive
- **THEN** they cost less than fifteen readings of that row, and the row keeps what it held

#### Scenario: several windows connect together
- **GIVEN** a turn taken back with 4 MB of outputs already finished
- **WHEN** a window connects
- **THEN** its frame is built with less than 1 MB, and two windows read the same timeline
