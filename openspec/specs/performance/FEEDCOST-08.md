### Requirement: FEEDCOST-08 — A card's frame is written into the plan tree

A `task:updated` frame for a card that kept its column and its parent SHALL be
written into the plan tree the goals are drawn from, without reading it. What
such a frame cannot say (a signal, a link made through the API, which has no
frame) SHALL be read at the soonest two minutes after the last read; with no
frame, nothing is read. A created or deleted card, a change of column or parent,
and an open card the tree does not hold SHALL cause a read. So SHALL the return of the
socket, whose frames were lost while it was down.

#### Scenario: a card is retitled
- **GIVEN** the goals of a board on screen
- **WHEN** a frame gives one of its cards a new title and the same column
- **THEN** the title SHALL change with no read, and one read SHALL follow two minutes after the last one
