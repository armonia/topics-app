### Requirement: PROJECT-FILING-01 — A parent takes the folder place of the project merged into it

When a project joins a parent with `accorpa` while the project is filed in a sidebar folder and the parent is filed in none, the server SHALL give the parent that folder and that position, and remove the project's own filing, so the project is drawn inside its parent's row. A parent that is already filed SHALL stay where it is, and so SHALL the filing of the joining project. A link with `separa` SHALL change no filing.

#### Scenario: A project made around a filed one
- **GIVEN** a project filed in a folder, and a newly registered project for the directory around it
- **WHEN** the first is merged into the second
- **THEN** the folder SHALL list the second in the same position, and the first inside it

#### Scenario: The parent already has a place
- **GIVEN** a parent filed in one folder and a project filed in another
- **WHEN** the project is merged into the parent
- **THEN** both filings SHALL stay as they were

#### Scenario: A link that keeps the rows apart
- **GIVEN** a filed project and an unfiled parent
- **WHEN** they are linked with `separa`
- **THEN** the project SHALL stay in its folder
