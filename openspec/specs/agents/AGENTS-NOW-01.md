### Requirement: AGENTS-NOW-01 — «Now» fits one screen, live work first

«Now» SHALL answer in this order: who is at work and on what, what needs the person, what is broken and whether an agent is on it, what starts next. Each box SHALL show at most five rows and fold the rest behind their number. Who works SHALL come before who waits on its own commands. The work of a chat or a card SHALL be listed once: a session of the proxy in a folder of Topics, or silent for two minutes, SHALL NOT be a row of its own, and sessions with no title SHALL be one row with their number. The automations that only wait to be switched on SHALL be one row when they are more than one, which opens on them in place with the buttons that switch on and remove.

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
