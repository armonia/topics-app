### Requirement: WINDOW-10: A tab brought back is seen going back

When "Riporta" or the entry of the tab's menu sends a tab back to the main window, a
picture of the torn-off window SHALL go from where the window is to the tab in the main
window, shrinking to its width, and SHALL fade on it while the tab shows. It takes
400 ms on `cubic-bezier(0.32, 0.72, 0, 1)`: the window sets off at once and settles
without a bounce, as the system's Quick Look panel goes back to the icon of its file.

- the picture SHALL be taken before the tab is asked back, or it would be of a window
  without it, and the tab SHALL wait for it 60 ms at most. No picture, no answer from the
  shell or from the page, an app older than the flight: the tab comes back, without it;
- the picture SHALL lie still over its window until the tab is drawn and the conversation
  has taken the place of the grey rows of an opening chat, for 450 ms at most;
- the main window SHALL come forward once the picture is laid, 250 ms after the click at
  most: raising it first kept the shell busy, and the picture was laid too late to fly;
- the picture SHALL have a light edge, as a dark window of the system: a dark one is
  otherwise lost on the dark window it flies over;
- the picture SHALL wait for the tab 1000 ms at most, then leave, and a window that went
  out of sight under it SHALL be there again at once: the main window did not take the tab;
- a window that gives up its last tab SHALL go out of sight under its picture, before it
  sets off, SHALL NOT be drawn empty, and SHALL close when the flight is over: closing it
  meanwhile kept the main window from drawing the chat;
- the end of a flight SHALL free its own window only: two can be brought back half a
  second apart;
- every flight SHALL leave one line in `topics-window.log`: how long after the click each
  step came, and why there was no flight;
- the tab in the strip SHALL be out of sight 900 ms at most, and never when there is no
  picture to wait for;
- the tab can still move while the picture is on the way, as the strip of its project
  opens up: the picture SHALL bend towards it, without stopping and without a jerk;
- a window with other tabs SHALL stay where it is, and its picture SHALL go all the same;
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
- **THEN** its content SHALL be in front at once, and its tab in sight within 900 ms
