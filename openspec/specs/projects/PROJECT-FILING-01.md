### Requirement: PROJECT-FILING-01 — A parent with no folder is drawn where its merged project is filed

While a project filed in a sidebar folder is merged (`accorpa`) into a parent filed in none, the sidebar SHALL draw the parent in that folder and position, with the project inside its row. The stored filing SHALL NOT change: after the two are separated, the merge is undone or the parent is deleted, each is where it was. A parent that is already filed SHALL stay where it is, and a link with `separa` SHALL change nothing. A move the person makes on the drawn parent SHALL move the stored filing of that project.

#### Scenario: A project made around a filed one
- **GIVEN** a project filed in a folder, merged into a newly registered parent for the directory around it
- **WHEN** the sidebar is drawn
- **THEN** the folder SHALL list the parent, with the project inside it, and no filing SHALL be written

#### Scenario: Taken apart again
- **GIVEN** a parent drawn in the place of its merged project
- **WHEN** they are separated, or the parent is deleted
- **THEN** the project SHALL be in its folder and the parent in none, as stored
