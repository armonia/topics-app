### Requirement: NAV-TRAIL-02 — Two arrows in the column's header, a page's own history first

The column's header SHALL hold back and forward between the bell and the «+»,
the pair 56px wide; on a phone the title SHALL hold back alone. While the column is
closed the pair SHALL be beside the command that reopens it, at the top left of the
content: a torn-off window, which starts without the column, has it from the start. An arrow with
nowhere to go SHALL be disabled where it is: nothing in the header SHALL move.
A held press, or the right button, SHALL list where that arrow can go, the
nearest first, in the app's one menu.

⌘[ and ⌘], and the arrows, SHALL move the web page in front while it says it has
somewhere to go, and the tabs after that. In a code editor the keys SHALL stay
the editor's, and with Ctrl a terminal's.

#### Scenario: nothing visited yet
- **WHEN** the app opens on its first tab
- **THEN** both arrows SHALL be visible and disabled

#### Scenario: the column is closed
- **GIVEN** two tabs visited and the column open
- **WHEN** the column is closed
- **THEN** back SHALL be in sight, beside the command that reopens the column, and SHALL work

#### Scenario: a web page with history
- **GIVEN** a web page in front that has gone from one address to another
- **WHEN** ⌘[ is pressed twice
- **THEN** the first press SHALL take the page back, the second SHALL show the tab visited before
