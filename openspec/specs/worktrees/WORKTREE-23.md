### Requirement: WORKTREE-23 — An archived chat takes its evidence folder with it

Every chat SHALL have an evidence folder of its own, named in the context of the chat, which SHALL say that temporary
files go in no other folder under the media folder, the one of the work they are for included. A sub-agent SHALL be told
the folder of the chat that launched it, and the chat of an open card the folder of the card. An agent in a terminal,
which has no such folder, SHALL be told to leave them in the temporary folder of the system. The folder named to a chat
SHALL sit under the app data root, so that a file in it can be attached to a card. A folder that an earlier release put
under the database folder SHALL leave on archive like any other. When a chat is archived the
system SHALL remove its evidence folder, within a minute and without any timed job of its own, through the Trash.
Files the chat showed or attached (in the text of a message, in the media of a message, in what a pane opened, in the
pictures of a question, on a card), files that something still to run or to be sent names (a scheduled job, a wait on a
file, the bar of a card, a message in the queue) and prompt or text files SHALL be copied to the chat's attachments before the folder
leaves, and the stored references rewritten. A file that a kept page, stylesheet or text names (`src`, `href`, `srcset`,
`url()`, `@import`, a Markdown link) SHALL be copied with it, keeping its place beside it. The search of the stored
messages SHALL NOT stop the server: it SHALL read them in steps, holding no write lock, and of the other chats only what
was written since the archived chat exists. A file the agent only worked with SHALL leave with the folder. Folders
that already exist elsewhere under the media folder SHALL NOT be touched. Once the evidence folder of a chat weighs a
gigabyte or more, the context of the chat SHALL say how much, in whole gigabytes, and ask to delete the intermediates
that can be regenerated, keeping sources, finals and what was shown or attached.

#### Scenario: A file of the folder can be attached
- **WHEN** the database folder of the server is not under the app data root and a chat puts a file in its folder
- **THEN** the file SHALL be accepted as an attachment

#### Scenario: A folder left in the database folder leaves too
- **WHEN** a chat with a folder under the database folder is archived, or was archived while the server was down
- **THEN** that folder SHALL be gone and what the chat showed from it SHALL still be on disk

#### Scenario: What was shown survives the archive
- **WHEN** a chat writes three files in its folder, shows one and is archived
- **THEN** the folder SHALL be gone and the shown file SHALL still open
- **AND** another open chat SHALL keep its own folder

#### Scenario: A shown page keeps its pictures
- **WHEN** a chat shows a page that names pictures of its folder and is archived
- **THEN** the moved page SHALL still show them

#### Scenario: What is still to run keeps its files
- **WHEN** a scheduled job, a wait on a file, the bar of a card or a message in the queue names a file of the folder and the chat is archived
- **THEN** the file SHALL still be on disk, and each of them SHALL name it where it is

#### Scenario: A heavy folder is told its weight
- **WHEN** the evidence folder of a chat weighs a gigabyte or more
- **THEN** the context of the chat SHALL say about how many gigabytes it weighs

#### Scenario: Reopening is quiet
- **WHEN** the archived chat is reopened
- **THEN** no error SHALL appear and the chat SHALL be told the same folder

#### Scenario: A sub-agent writes with its launcher
- **WHEN** a chat launches a sub-agent
- **THEN** the sub-agent SHALL be told the folder of that chat
