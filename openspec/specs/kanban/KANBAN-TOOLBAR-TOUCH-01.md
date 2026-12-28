### Requirement: KANBAN-TOOLBAR-TOUCH-01 — A finger sees that the board's toolbar goes on

Under a finger, at every width, the board's toolbar SHALL show an arrow on its right edge while there are commands past it, and SHALL take it away at the end of the scroll. With a mouse, from 640 up, there SHALL be none.

#### Scenario: an upright tablet
- **GIVEN** a tablet of 834x1194 with the board on screen
- **WHEN** the toolbar is wider than the board
- **THEN** the arrow is on its right edge, and it leaves once the toolbar is scrolled to its end
