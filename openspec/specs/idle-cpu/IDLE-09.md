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

Kept awake and not on screen, the page SHALL paint nothing (IDLE-08) and its
periodic reads SHALL stop as in a hidden one, each read again once when the window
is back in view; what follows the live channel SHALL go on. It SHALL take a new
version of the client by itself, as a hidden one does, but never while an agent
uses a page of the window or left text typed in it: then it SHALL show the notice,
and reload when that page is no longer in use, if the window is still out of view.

Closed with its red button or hidden with Cmd+H, the window SHALL stay awake in the same way: as long as
the hold lasts it is transparent, deaf to the mouse and behind the others, and when
the hold ends it is taken off the screen and sleeps. Shown again, or given the
keyboard, it SHALL be as it was.

NOT covered: a minimised window, and one in full screen closed or hidden, are
suspended by WebKit all the same, hold or not.

#### Scenario: two chats work behind another app
- **GIVEN** the desktop app behind other windows, on mains
- **WHEN** a turn starts and then a second one
- **THEN** the shell gets one hold and the page keeps following both
- **WHEN** both have ended and two minutes pass
- **THEN** the shell gets one release and the app may sleep

#### Scenario: a new version while an agent fills a form
- **GIVEN** the window covered and kept awake, and an agent's page with a form half filled
- **WHEN** a new version of the client arrives
- **THEN** the window does not reload and the form stays as it was
- **WHEN** the page is no longer in use
- **THEN** the window reloads by itself

#### Scenario: the window is covered for hours
- **GIVEN** the window fully covered and kept awake
- **WHEN** time passes
- **THEN** the periodic reads of system state, processes and presence do not run
- **WHEN** the window is in view again
- **THEN** each of them reads at once

#### Scenario: the window is closed while a chat works
- **GIVEN** a turn at work, on mains
- **WHEN** the person closes the window with its red button
- **THEN** nothing of it is seen or takes a click, and the page keeps following the turn
- **WHEN** the turn has ended and two minutes pass
- **THEN** the window is off the screen and the app may sleep
- **WHEN** the person clicks the icon in the dock
- **THEN** the window is where it was, in full view

#### Scenario: the app is hidden while a chat works
- **GIVEN** a turn at work, on mains
- **WHEN** the person hides the app with Cmd+H, or hides it first and the turn starts after
- **THEN** nothing of it is seen or takes a click, and the page keeps following the turn
- **WHEN** the app is shown again
- **THEN** the window is where it was; one closed before stays closed

#### Scenario: on battery
- **GIVEN** a laptop on battery with a turn at work
- **WHEN** time passes
- **THEN** nothing is held, and plugging it in asks for the hold

#### Scenario: the server starts again
- **GIVEN** a hold for a turn at work
- **WHEN** the server stops and comes back with no turn
- **THEN** the shell has dropped the hold and is not asked for another
