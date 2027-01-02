### Requirement: PROJECT-16 — A project is archived by its row, chats or no chats

«Archive project» in the sidebar SHALL archive the chats of the project (its working copies included) and SHALL mark its `projects` row archived; «Restore project» SHALL undo both. A project with no chats SHALL be archivable: `POST /api/topics/bulk-archive` SHALL answer 200 with `count` 0. An entry with no `projects` row SHALL leave the sidebar without an error. Archiving a folder of projects SHALL NOT archive the projects inside it: they SHALL move to the first level and SHALL go back when the folder is restored, and the person SHALL be told before the archive commits. A failure SHALL be said in the language of the interface.

A row on screen for a project that is not marked archived SHALL offer «Archive project», whatever the state of its chats, in the context menu, the touch menu and the row button. For an entry with no `projects` row, it is archived only when all its chats are, no tab of it is open, it is not pinned and nothing else holds the row. Archiving SHALL empty the project's tab record on the server and drop its pin, so no saved pane brings the row back; for an entry with no `projects` row the pins of its chats, its tabs and its closed browsers SHALL go too. The menu SHALL say when the folder is no longer on disk. When the project has open cards, terminals or enabled scheduled jobs, the person SHALL be told how many of each and SHALL confirm before anything is archived. Restoring SHALL reopen only what the archive closed, on both servers: the chats it archived and no chat archived before it, the panes of the project, its pin and the tabs that were open. For a project with nothing noted by an archive, restoring SHALL open the project tab and reopen no chat.

#### Scenario: An empty project is archived
- **GIVEN** a registered project with no chats, with a row in the sidebar
- **WHEN** it is archived from the sidebar
- **THEN** the row SHALL be gone, also after a reload, and SHALL offer «Restore project» while archived rows are shown

#### Scenario: A folder is archived
- **GIVEN** a folder holding two projects
- **WHEN** it is archived and later restored
- **THEN** the two projects SHALL be on the first level in between and inside the folder afterwards

#### Scenario: A project whose chats are all archived is archived
- **GIVEN** a row in the sidebar over chats that are all archived, the folder on disk or not
- **WHEN** its menu is opened
- **THEN** it SHALL offer «Archive project», and after it the row SHALL be gone, also after a reload

#### Scenario: Archive and restore give back the same project
- **GIVEN** a project with a chat archived before, an open card and an open terminal
- **WHEN** it is archived, after the person confirms, and then restored
- **THEN** its chats, panes and pin SHALL be as before the archive, the older chat still archived, the card and the terminal untouched
