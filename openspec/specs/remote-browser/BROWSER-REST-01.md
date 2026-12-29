### Requirement: BROWSER-REST-01 - A page nobody watches and nobody drives SHALL stop running

A page of the server's browser with no viewer and no action for 30 seconds SHALL be frozen, and SHALL run again before the next action or viewer reaches it.

#### Scenario: an animated page left open
- **GIVEN** a page an agent opened and nobody is watching
- **WHEN** no action has reached it for 30 seconds
- **THEN** it is frozen
- **AND** the next action thaws it before it runs
