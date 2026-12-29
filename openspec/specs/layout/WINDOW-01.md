### Requirement: WINDOW-01: A tab dragged out of its window gets a window of its own

On the desktop app for macOS, dragging a tab from the sidebar or from the tab bar
and releasing it outside every Topics window SHALL open a new window under the
pointer with that tab in it. Any tab of the window SHALL work (chat, terminal,
browser, board, project), and the tabs inside a project too (WINDOW-06).

While the tab is outside, a preview at the pointer SHALL show where the window
opens, and the tab's place SHALL keep a dashed outline. Esc SHALL cancel at any
moment between the start and the release, however short the press. A key pressed
in between that cannot be told from Esc SHALL cancel too; a modifier alone, or a
key pressed before the start or after the release, SHALL NOT.

Where the drag ended SHALL be decided by the shell, from the pointer and the
mouse button read from the system, and never from the page's `dragend`. If the
window cannot be opened, the tab SHALL go back to where it was.

#### Scenario: released on the desktop
- **GIVEN** two tabs in the main window
- **WHEN** the user drags one out and releases it on the desktop
- **THEN** a window SHALL open there with that tab, and the main one SHALL keep the other

#### Scenario: the pointer leaves the window
- **GIVEN** a drag with a drop zone lit inside the window
- **WHEN** the pointer goes out, on any side, in the app or on the web
- **THEN** no zone of that window SHALL be lit, and it SHALL be again when the pointer comes back
- **AND** on the web a release out there SHALL change nothing
- **AND** on the column, where a tab can be dropped too, only the column's own target SHALL be lit

#### Scenario: Esc
- **GIVEN** a tab being dragged outside the window
- **WHEN** the user presses Esc
- **THEN** no window SHALL open and no tab SHALL move

#### Scenario: dragend at 0,0
- **GIVEN** a drag released inside the window
- **WHEN** its `dragend` reports 0,0
- **THEN** the tab SHALL NOT leave the window and SHALL NOT close

#### Scenario: the app is too busy to open the window
- **GIVEN** a tab released on the desktop while the app does not answer for more than 15 seconds
- **THEN** either the window SHALL open with the tab or the tab SHALL go back to its place, and an empty window SHALL NOT open

#### Scenario: the shell comes to the drag after its release
- **GIVEN** an app so busy that the tab was released before the shell followed it, and the pointer has moved since
- **THEN** the tab SHALL stay where it was, since the place of the release is not known

#### Scenario: Windows and Linux
- **GIVEN** the desktop app on Windows or on Linux
- **THEN** no tab SHALL be dragged out, and the menu entry SHALL open the same pop-out as before

#### Scenario: the app is busy during the drag
- **GIVEN** a drag during which the app does not answer the shell
- **WHEN** the user releases the tab on another Topics window or on the desktop
- **THEN** the place of the release SHALL decide, as soon as the app answers

#### Scenario: a click in a project's chat that has its own window
- **GIVEN** a project's chat open in a window of its own, dragged out or popped out
- **WHEN** the user clicks in it, on the «+» of the message field for one
- **THEN** the chat SHALL stay in front, with what the click opened, and its project SHALL NOT open beside it
