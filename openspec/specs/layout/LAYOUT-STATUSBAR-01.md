### Requirement: LAYOUT-STATUSBAR-01 — Nothing is drawn under a tablet's status bar

Opened from the Home screen of an iPad, the app SHALL keep clear the height of the status bar, 32 points, when the system declares at the top an inset shorter than any status bar an iPad has had (20 points): lying on its side the system said 10 under a bar of 32, and the time and the battery were drawn over the column's header and the tabs. Any other inset SHALL be used as the system gives it, 0 included, and it SHALL be read again when the tablet turns. The column's header and the first row of the content SHALL start under that height. In the band under the home indicator the column's foot SHALL be solid, so no row is seen behind it.

#### Scenario: an iPad on its side
- **GIVEN** an iPad opened from the Home screen, whose system declares 10 points at the top
- **WHEN** the app is on screen
- **THEN** the column's header and the tabs start 32 points from the top

#### Scenario: the page already starts below the bar
- **GIVEN** an iPad whose system starts the page under the status bar and declares 0
- **THEN** the app adds nothing at the top

#### Scenario: the foot
- **GIVEN** a home indicator band of 20 points and a list longer than the column
- **WHEN** rows pass behind the foot
- **THEN** none is seen in that band
