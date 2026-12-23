### Requirement: WINDOW-03: A click on a tab of another window brings that window forward

A tab lives in one window. Clicking its row, whatever its kind, SHALL bring
forward the window that holds it, with that tab selected, and SHALL NOT open a
copy. The row SHALL carry the "in another window" mark. If that window cannot be
reached, the tab SHALL be opened here, a chat after asking.

#### Scenario: a tab in a torn-off window
- **GIVEN** the board in a torn-off window
- **WHEN** the user clicks Board in the main window
- **THEN** the torn-off window SHALL come forward, and the main one SHALL NOT open the board
