### Requirement: WINDOW-02: A tab dropped on another Topics window moves there

Releasing a dragged tab on another Topics window SHALL move it into that window
and bring that window forward. The window meant SHALL be the frontmost one under
the pointer, other applications included: a Topics window covered by another
application is not a target. The tab SHALL be open in one window only.

A torn-off window left without tabs SHALL close.

#### Scenario: back to the main window
- **GIVEN** a chat in a torn-off window
- **WHEN** the user drags it onto the main window
- **THEN** the main window SHALL show it, and the emptied window SHALL close
