### Requirement: FEEDCOST-10 — One fact redraws the window once

A chat's open turn is told by this window's stream and by the server's registry,
a moment apart. The surfaces that list who works SHALL read the two as one set,
which changes only when a chat enters or leaves it. The cards of the board SHALL
keep their identity across a read by id, whatever place they come back in.

#### Scenario: both sources tell the same turn
- **GIVEN** a project row on screen
- **WHEN** a turn of its chat starts in the stream and then in the registry
- **THEN** the row SHALL redraw once

#### Scenario: a card arrives on top of the board
- **GIVEN** a board already read
- **WHEN** the next read has one new card before the others
- **THEN** every card that did not change SHALL be the same object as before
