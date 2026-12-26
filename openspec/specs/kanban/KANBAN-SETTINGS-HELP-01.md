### Requirement: KANBAN-SETTINGS-HELP-01 - A board setting explains itself to a finger

A setting of the board settings panel that carries an explanation SHALL offer a
button beside its name that writes the explanation as a visible line under the
row, and hides it when pressed again. The explanation SHALL NOT exist only as a
hover tooltip, and opening it SHALL NOT change the setting. On a touch device
the button SHALL be at least 44px wide and tall.

#### Scenario: a tap opens the explanation

- **GIVEN** the settings of a board on a touch device
- **WHEN** a person taps the button beside a setting's name
- **THEN** the explanation shows under the row and the setting keeps its value
