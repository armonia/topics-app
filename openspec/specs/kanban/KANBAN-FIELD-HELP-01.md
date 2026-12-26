### Requirement: KANBAN-FIELD-HELP-01 - A board setting explains itself under a finger, on a field drawn from the tokens

Every explained setting of the board settings panel SHALL carry a button that,
on a tap, writes its explanation as visible text under the row, and on a second
tap removes it. A tooltip alone SHALL NOT be the only way to read it. The tap
SHALL NOT change the setting. On a coarse pointer the button SHALL measure at
least 44px on each side.

The text fields of the panel SHALL take their fill, border and focus from the
design tokens; no hand-written black or white fill SHALL be used on them.

#### Scenario: a tap opens the explanation and leaves the setting alone

- **GIVEN** the settings of a board on a touch screen
- **WHEN** a person taps the help button of a setting
- **THEN** its explanation is shown under the row and the setting keeps its value

#### Scenario: a second tap closes it

- **GIVEN** an open explanation
- **WHEN** the person taps the same button again
- **THEN** the explanation is gone
