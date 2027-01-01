### Requirement: NEWTAB-ARC-07 — An empty new tab closes for good, and a project has one

An empty new tab SHALL close, whichever way it is asked: the circle and the menu
of its row in the column, the X of its tab, the middle button on either, ⌘W, and
on a phone the menu of a long press. This SHALL hold out of a project and inside
one, with the project on screen or not. Closed, it SHALL NOT come back after a
reload, however long after the close, nor be put back by another window or
device that had it open: there it goes too.

Where a project already has an empty new tab, «+» and ⌘T in that project SHALL
go to it, with the caret in its field, and make no other. A tab with something
written or pasted in it is not empty: then a new one SHALL open. One already
counting down to its close is not there either.

#### Scenario: the circle of a row inside a project
- **GIVEN** a project with two empty new tabs
- **WHEN** the circle of the second one's row is pressed and its countdown ends
- **THEN** that row and its tab SHALL go, and the first SHALL stay
- **AND** after a reload it SHALL NOT be there, here or in another window

#### Scenario: the «+» of a project that has one
- **GIVEN** a project with an empty new tab, and a chat in front
- **WHEN** the «+» of the project is pressed
- **THEN** the empty tab SHALL come to the front with the caret in its field
- **WHEN** something is written in it and «+» is pressed again
- **THEN** a second, empty one SHALL open
