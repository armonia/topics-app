### Requirement: FEEDCOST-04 — An idle window runs no clock where a frame exists

The client SHALL NOT read the streaming snapshot on a fixed interval: it reads at
the start, on the frames that can change it, and twice after the socket comes
back; a follow-up round stays armed only while something is at work. The scripts
list, with the socket held and no ports on screen, SHALL be read on a frame, with
a round of five minutes left to repair a missed one. The scheduled jobs have no
frame for a run, so their list is read every 15 s, and only while on screen.

#### Scenario: nothing is at work
- **GIVEN** a window whose chats are all at rest
- **WHEN** time passes with no frame
- **THEN** no timer SHALL be armed for the streaming snapshot

#### Scenario: a turn lights up with no frame of the list
- **GIVEN** a window that took a turn for over because two snapshots in a row did not list it
- **WHEN** a line or a tool call of that turn lights it again
- **THEN** a follow-up round SHALL be armed, so that its end is caught even when its frame is lost
