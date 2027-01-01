### Requirement: AGENTS-NOW-01 — «Now» fits one screen, live work first

«Now» SHALL answer in this order: who is at work and on what, what needs the person, what is broken and whether an agent is on it, what starts next. Each box SHALL show at most five rows and fold the rest behind their number. Who works SHALL come before who waits on its own commands. The work of a chat or a card SHALL be listed once: a session of the proxy in a folder of Topics, or silent for two minutes, SHALL NOT be a row of its own, and sessions with no title SHALL be one row with their number. The automations that only wait to be switched on SHALL be one row when they are more than one, which opens on them in place with the buttons that switch on and remove.

A box SHALL say that nothing is there only when no row of it is, the row of the Board's cards included, and only once everything it draws from was read.

#### Scenario: only cards wait
- **GIVEN** no question, nothing to decide and one card that waits for the person
- **WHEN** «Now» opens
- **THEN** the box says how many cards wait, with the number of the Board tile, and does not say that nothing waits

#### Scenario: more faults than fit
- **GIVEN** fourteen automations broken
- **WHEN** «Now» opens at 1440 by 900
- **THEN** five are in sight, a line says how many more, and the four boxes are in the screen

#### Scenario: many to switch on
- **GIVEN** twenty-six automations made by an agent and never switched on
- **WHEN** «Now» opens
- **THEN** one row says how many, and opening it lists them with their buttons

#### Scenario: a chat seen twice
- **GIVEN** a chat of Topics at work, seen again through the proxy
- **WHEN** «Now» opens
- **THEN** it is listed once, by its name
