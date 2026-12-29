### Requirement: WINDOW-10: A tab brought back is seen going back

When "Riporta" or the entry of the tab's menu sends a tab back to the main window, a
picture of the torn-off window SHALL go from where the window is to the tab in the main
window, shrinking to its width, and SHALL fade on it while the tab shows. It takes
400 ms on `cubic-bezier(0.32, 0.72, 0, 1)`: the window sets off at once and settles
without a bounce, as the system's Quick Look panel goes back to the icon of its file.

- the flight SHALL NOT delay the tab: the tab is asked back first, and its content SHALL
  be drawn, alive and in front under the picture. No picture, no answer from the shell or
  from the page, an app older than the flight: the tab comes back at once, without it;
- taking the picture SHALL NOT hold up the main window, however busy the computer, and
  one that takes more than 500 ms SHALL NOT be shown: the tab is back already;
- the tab in the strip SHALL be out of sight 600 ms at most;
- the tab can still move while the picture is on the way, as the strip of its project
  opens up: the picture SHALL bend towards it, without stopping and without a jerk;
- the picture SHALL wait for the tab 700 ms at most, then leave;
- a window with other tabs SHALL stay where it is, and its picture SHALL go all the same;
- a window that gave up its last tab SHALL go out of sight as its picture sets off;
- from a window in full screen nothing SHALL fly: the system slides that display away;
- the main window SHALL be brought forward as before: covered, in full screen, in the
  Dock or on another display;
- with less motion asked of the system nothing SHALL fly and nothing SHALL fade.

#### Scenario: one of three tabs
- **GIVEN** a torn-off window with three tabs
- **WHEN** the user presses "Riporta"
- **THEN** a picture of the window SHALL go to the tab in the main window
- **AND** the window SHALL stay, with the other two

#### Scenario: a shell that does not answer
- **GIVEN** a shell that never says whether the picture set off
- **WHEN** the tab is brought back
- **THEN** its content SHALL be in front at once, and its tab in sight within 600 ms
