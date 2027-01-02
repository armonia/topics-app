### Requirement: IDLE-09 - The desktop window stays awake while a chat works, and only then

On a Mac, out of sight, the system suspends the window's page after some seconds:
whoever comes back finds old states and a queue of events to work off. While at
least one turn of this server is at work and the computer runs on mains, the
server SHALL ask the desktop shell for ONE hold, whatever the number of turns,
and SHALL release it two minutes after the last turn ended. A turn that waits for
a person SHALL NOT count as work.

The window SHALL NOT be kept awake for the whole life of the app, nor by a
setting of it: with nobody at work it sleeps as any other. On battery, or when the
power source cannot be read, it SHALL NOT be held, and unplugging SHALL end the
hold within half a minute or so. The hold SHALL end with the connection between
shell and server, and a server that starts again SHALL hold only for turns it has.
The hold SHALL NOT keep the computer itself from sleeping.

Kept awake and not on screen, the page SHALL paint nothing (IDLE-08) and SHALL
take a new version of the client by itself, as a hidden one does.

#### Scenario: two chats work behind another app
- **GIVEN** the desktop app behind other windows, on mains
- **WHEN** a turn starts and then a second one
- **THEN** the shell gets one hold and the page keeps following both
- **WHEN** both have ended and two minutes pass
- **THEN** the shell gets one release and the app may sleep

#### Scenario: on battery
- **GIVEN** a laptop on battery with a turn at work
- **WHEN** time passes
- **THEN** nothing is held, and plugging it in asks for the hold

#### Scenario: the server starts again
- **GIVEN** a hold for a turn at work
- **WHEN** the server stops and comes back with no turn
- **THEN** the shell has dropped the hold and is not asked for another
