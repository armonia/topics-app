### Requirement: TOUCH-EDGE-01 — An edge that resizes moves under a finger

The column's edge, the edge of a project's panel, the lines between its sections and the lines between splits SHALL be taken by a mouse, a finger or a pen along one path of pointer events, with the pointer captured for the length of the drag. Where the pointer is a finger, each of those edges SHALL carry a small mark at rest; with a mouse there SHALL be none. A finger SHALL take an edge from anywhere in the 44 points around it, and only once it moves across it: a tap there SHALL still reach what is under it, and a movement along the edge SHALL still scroll. Dragged past its narrowest width the column SHALL slide away with the finger and close on release; closed, it SHALL come back from the left border of the screen at the width it had. The width SHALL be remembered on that device. From the border of the screen the first movement SHALL decide, so the drag is claimed before the system takes it as «back».

#### Scenario: the column on a tablet
- **GIVEN** a tablet with the column open at 256
- **WHEN** a finger that started 20 points beside the line moves 70 points to the right
- **THEN** the column and the content beside it are under the finger all along, and the column stays at 326, after a reload too

#### Scenario: closed and back
- **GIVEN** the column at 300
- **WHEN** a finger drags its edge to 120, and later drags from the left border to 240
- **THEN** the first closes it and the second opens it at 300

#### Scenario: a tap and a scroll beside the line
- **GIVEN** a finger 14 points inside the column's edge
- **WHEN** it taps, or moves up along the edge
- **THEN** the row opens, or the list scrolls, and the edge stays where it is

#### Scenario: a mouse
- **WHEN** the pointer is a mouse
- **THEN** no mark is drawn, the edge drags as before, and a closed column has no edge to take
