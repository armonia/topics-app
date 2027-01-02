### Requirement: FEEDCOST-11 — The column draws again only the rows that say something new

The column reads the whole state of attention, turns, cards and sub-agents, and
works out at each event what every row says. A row (a chat, a terminal, a browser
page, the header of a project) SHALL be compared by the value of what it says, and
SHALL stay as it is when nothing of it changed. Its handlers SHALL keep their
identity from one render of the column to the next and SHALL always act on the
column as it is now. What a row reads by itself (one answer of the board, the words
of an age) SHALL wake it only when that answer changes.

#### Scenario: a chat starts to work
- **GIVEN** a column with many projects and chats
- **WHEN** the background work of one chat changes
- **THEN** the rows of the other chats and projects SHALL NOT be drawn again

#### Scenario: a press on a row that was not drawn again
- **GIVEN** a row that stayed as it was while the column changed
- **WHEN** the person presses it
- **THEN** the press SHALL run the column's newest handler, never the one of an older render

#### Scenario: a card moves on another board
- **GIVEN** a project's row that says how many cards of its board are open
- **WHEN** a card of another board changes
- **THEN** that row SHALL NOT be drawn again

#### Scenario: several changes in one frame are one measure
- **GIVEN** the column with its rows, which slide to a new place when their order changes
- **WHEN** the column is drawn three times before the next frame is painted
- **THEN** its rows are measured once, on the layout the frame makes anyway
- **AND** a row that changed place travels from where it was last seen
