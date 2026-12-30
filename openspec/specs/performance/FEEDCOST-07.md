### Requirement: FEEDCOST-07 — A card's frame is written into the rows

A `task:created`, `task:updated` or `task:deleted` frame that carries its answer
SHALL be written into the rows a board holds, a column move included, without
reading the list. What a frame cannot say about the other cards SHALL be read at
the soonest two minutes after the last read when a card moved, entered or left,
and five minutes after it when a card changed in place; with no frame, nothing
is read. A frame that cannot answer SHALL cause a read at once, and so SHALL a frame
that changes a link between cards: the count and the chain of the card at the
other end are in no frame. The steps of a card are such a link: a step that is
born, closes, reopens or is deleted SHALL cause a read at once when the counts
of its parent on the board do not say it. A read that leaves after a frame SHALL
reach the server: an answer from before the frame SHALL NOT be written over it.

#### Scenario: a card changes column
- **GIVEN** a board on screen
- **WHEN** a frame says a card moved to another column
- **THEN** the card SHALL be in that column with no read, and one read SHALL follow two minutes after the last one

#### Scenario: the card another one waits on closes
- **GIVEN** a board holding a card that waits on a step with no card of its own
- **WHEN** a frame says that step is done
- **THEN** the «waiting on» chip SHALL go out with no read

#### Scenario: a card that was waiting closes
- **GIVEN** a board holding a card that two others wait for, one of them a step with no card of its own
- **WHEN** a frame says one of the two is done
- **THEN** the board SHALL be read at once, and the count of the card they waited for SHALL go down

#### Scenario: a card gets a new step
- **GIVEN** a board holding a card
- **WHEN** a frame says a step of that card was created
- **THEN** the board SHALL be read at once, and the card SHALL list the new step

#### Scenario: a card is born while the page opens
- **GIVEN** a page that read the board and still owes the read of the socket's first open
- **WHEN** a frame says a card was created before that read leaves
- **THEN** the read SHALL ask the server again, and the card SHALL stay on the board
