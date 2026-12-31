### Requirement: PROJECT-FILING-01 — A new project is born in the sidebar folder of its neighbours

When a project is registered and it is not already filed nor inside a filed project, the server SHALL file it once, at the end of a sidebar folder, as follows. If filed projects sit inside its directory, the folder that holds more than half of them. Otherwise the server SHALL look at the nearest directory above it that holds filed projects, and use the folder that holds more than half of them and at least two. In every other case the project SHALL stay on the first level. Filing happens only at registration, so a project the person moves out stays out.

#### Scenario: A new client beside the others
- **GIVEN** two client projects filed in one folder, under the same directory
- **WHEN** a third project is registered under that directory
- **THEN** it SHALL be listed in that folder

#### Scenario: A directory made around a filed project
- **GIVEN** a filed project
- **WHEN** a directory that contains it is registered as a project
- **THEN** the new project SHALL be listed in the same folder

#### Scenario: Neighbours that do not agree
- **GIVEN** neighbours split evenly between two folders, or a single neighbour
- **WHEN** a project is registered beside them
- **THEN** it SHALL stay on the first level

#### Scenario: The column hears of it
- **GIVEN** a column already open
- **WHEN** a project is registered
- **THEN** it SHALL read the folders again, without a reload
