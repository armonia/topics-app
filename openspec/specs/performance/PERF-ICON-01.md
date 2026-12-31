### Requirement: PERF-ICON-01 — A burst of icon requests resolves the project folders once

A request for the icon of a known project SHALL NOT resolve every folder the
server references again when they were resolved moments before. A folder the
server did not know then SHALL be looked for again before it is refused.

#### Scenario: two requests one after the other
- **GIVEN** a registered project
- **WHEN** its icon is asked twice in a row
- **THEN** the list of projects is read once

#### Scenario: a project registered right after a request
- **GIVEN** an icon was just asked
- **WHEN** a new project is registered and its icon asked
- **THEN** it is not refused
