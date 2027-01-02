### Requirement: PROC-PANEL-01 — The Processes panel left open costs the server little

While the Processes panel is open, Topics SHALL read the ports of the running commands
when the panel opens, when a command that was not running before starts, and at the
panel's own round of 15 seconds; not at every start or stop of anything.

- A frame that lists the commands carries no ports: a row already shown SHALL keep its own.
- The detector of servers SHALL be woken when the panel opens, not by each of its requests:
  while nothing changes its pace slows down to one look every 32 seconds.
- The readings of the Mac SHALL be asked every 30 seconds, as often as the hub makes them.

On 2/1/2027, with agents at work, the open panel was worth about 4 points of a core: most
commands never open a port, so each start and stop asked for all of them again.

#### Scenario: an agent runs plain commands
- **GIVEN** the panel open and a command running that opens no port
- **WHEN** other commands start and stop
- **THEN** the command with no port does not make the ports be read again, and the ports shown stay

#### Scenario: the panel stays open
- **GIVEN** the panel open, asking every 15 seconds
- **THEN** only its first request wakes the detector

#### Scenario: a server starts
- **GIVEN** the panel open
- **WHEN** a command that was not running before is listed
- **THEN** its port is read at once
