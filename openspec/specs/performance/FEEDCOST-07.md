### Requirement: FEEDCOST-07 — A card's frame is written into the rows

A `task:created`, `task:updated` or `task:deleted` frame that carries its answer
SHALL be written into the rows a board holds, a column move included, without
reading the list. What a frame cannot say about the other cards SHALL be read at
the soonest two minutes after the last read when a card moved, entered or left,
and five minutes after it when a card changed in place; with no frame, nothing
is read. A frame that cannot answer SHALL cause a read at once.

#### Scenario: a card changes column
- **GIVEN** a board on screen
- **WHEN** a frame says a card moved to another column
- **THEN** the card SHALL be in that column with no read, and one read SHALL follow two minutes after the last one
