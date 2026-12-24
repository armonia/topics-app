### Requirement: WINDOW-05: A window comes forward only for a gesture of the user

A click, a drop or a menu entry MAY bring a window forward. A restart, a
reconnection or a change of the tabs SHALL NOT.

#### Scenario: restart with two windows
- **GIVEN** a torn-off window open at the last stop
- **WHEN** the app starts
- **THEN** that window SHALL open without taking the focus

#### Scenario: a group opens in another window
- **GIVEN** the main window on a group
- **WHEN** another window starts to show that group
- **THEN** the main window SHALL move to another group without raising that window
