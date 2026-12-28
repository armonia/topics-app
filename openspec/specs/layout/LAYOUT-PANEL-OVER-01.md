### Requirement: LAYOUT-PANEL-OVER-01 — A project's panel does not squeeze a narrow window

Under a finger, where a project's window is narrower than the width at which the shell itself stops being two columns, and on a screen up to 1024 wide whether its column is open or closed, the project's panel SHALL start closed and SHALL open over the work, leaving the work's width as it is. A tap beside it, or a file opened from it, SHALL close it. That state SHALL be its own: where the window has the room again, the panel SHALL be as it was left there. With a mouse the panel SHALL stay a column at every width.

#### Scenario: an upright tablet
- **GIVEN** a tablet of 834x1194 with the column open and a project whose panel was left open on the tablet's side
- **WHEN** the project is on screen
- **THEN** the panel is closed and the chat has all the width beside the column; the files command opens the panel over the chat, and the chat does not move

#### Scenario: turned back
- **WHEN** the tablet is turned on its side
- **THEN** the panel is beside the chat again

#### Scenario: a small tablet lying down
- **GIVEN** a tablet of 1024x768 with the column open and a project on screen
- **WHEN** the files command opens the panel, and a tap lands beside it
- **THEN** the panel opens over the chat and closes, and the chat neither moves nor changes width
