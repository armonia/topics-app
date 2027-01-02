### Requirement: WINDOW-03: A click on a tab of another window brings that window forward

A tab lives in one window. Clicking its row, whatever its kind, SHALL bring
forward the window that holds it, with that tab selected, and SHALL NOT open a
copy. The row SHALL carry the "in another window" mark. If that window cannot be
reached, the tab SHALL be opened here.

What is asked IN a project that another window has (its «+», its board, a view of it
chosen in the new tab) SHALL open there, and that window SHALL come forward.

#### Scenario: the «+» of a project that is in the main window
- **GIVEN** a project in the main window and a chat of it in a torn-off one
- **WHEN** the user presses the «+» on the project's row in the torn-off window
- **THEN** the main window SHALL come forward with a new tab in the project
- **AND** nothing SHALL be opened in the torn-off window

#### Scenario: a tab in a torn-off window
- **GIVEN** the board in a torn-off window
- **WHEN** the user clicks Board in the main window
- **THEN** the torn-off window SHALL come forward, and the main one SHALL NOT open the board

A tab SHALL NOT be dead anywhere. Its window counts only when it is open in the app
the person is using: on the web, on a phone and on another computer the tab SHALL be
shown as one of the main group, and the window that has it SHALL lose nothing. An app
from before the window commands SHALL be asked for the window alone, and SHALL tear
off as it always did.

#### Scenario: a phone
- **GIVEN** a tab in a torn-off window of the computer
- **WHEN** the user clicks its row on a phone
- **THEN** the tab SHALL open there, and SHALL still be in that window

#### Scenario: an older app
- **GIVEN** a page newer than the app, and a torn-off tab whose window is closed
- **WHEN** the user clicks its row
- **THEN** the tab SHALL open in the main window, without a reload
