### Requirement: PROJECT-16 — A project is archived by its row, chats or no chats

«Archive project» in the sidebar SHALL archive the chats of the project (its working copies included) and SHALL mark its `projects` row archived; «Restore project» SHALL undo both. A project with no chats SHALL be archivable: `POST /api/topics/bulk-archive` SHALL answer 200 with `count` 0. An entry with no `projects` row SHALL leave the sidebar without an error. Archiving a folder of projects SHALL NOT archive the projects inside it: they SHALL move to the first level and SHALL go back when the folder is restored, and the person SHALL be told before the archive commits. A failure SHALL be said in the language of the interface.

#### Scenario: An empty project is archived
- **GIVEN** a registered project with no chats, with a row in the sidebar
- **WHEN** it is archived from the sidebar
- **THEN** the row SHALL be gone, also after a reload, and SHALL offer «Restore project» while archived rows are shown

#### Scenario: A folder is archived
- **GIVEN** a folder holding two projects
- **WHEN** it is archived and later restored
- **THEN** the two projects SHALL be on the first level in between and inside the folder afterwards
