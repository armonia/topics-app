### Requirement: WINDOW-06: A tab changes window with everything it holds

The tabs inside a project (terminals, files, browsers, views) SHALL tear off, move
and come back as chats do (WINDOW-01 to WINDOW-04), staying tabs of their project:
same path, same working directory, a row in the project's card with the "in another
window" mark. A tab SHALL be in one place, and in one at least at every moment.

Changing window SHALL NOT end or restart anything:
- the process of a terminal SHALL be the same one. The server ends what a removed
  tab names, so a project's tab in a window SHALL NOT name its session or topic;
- a browser page SHALL be the same page, not reloaded, both leaving and when the
  window closes: its forms, its scroll and its scripts SHALL be as they were;
- text typed in a file and not saved SHALL go along (WINDOW-08).

Closing a torn-off window SHALL move its native pages to the main window before the
window ends. A page that cannot be moved SHALL be opened again at its address.

#### Scenario: a terminal's trip
- **GIVEN** a project's terminal running a shell
- **WHEN** it is torn off, its window is closed, and it is torn off again
- **THEN** the shell SHALL be the same process at every step

#### Scenario: a form filled in
- **GIVEN** a page in a torn-off window with a form filled in
- **WHEN** the window is closed
- **THEN** the page SHALL be in the main window with the form as it was

#### Scenario: the window does not open
- **GIVEN** a project's tab being torn off
- **WHEN** the window cannot be created
- **THEN** the tab SHALL be in its project
