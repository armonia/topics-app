### Requirement: PANELOAD-10 — The freshness of the data is said one way

The views that show how old their data is (Consumi, the accounts, the automations, the processes of the machine, the features) SHALL use one component and one formula: «updated now» or «updated N ago», with the exact time in the tooltip. Before the first reading it SHALL say that it is reading, with no age. When the source stopped answering it SHALL write «stopped» before the age of the last reading, not only change colour.

#### Scenario: a source that answers
- **WHEN** a view was read less than a minute ago
- **THEN** it says «updated now»

#### Scenario: a source that stopped
- **GIVEN** a view read three minutes ago
- **WHEN** its source stops answering
- **THEN** it says «stopped · updated 3m ago»
