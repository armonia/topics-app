### Requirement: TOPIC-FOLDER-01 - A project with folders of its own under it is a folder in the sidebar

A project merged (`accorpa`) under another whose folder exists and is not a linked git worktree SHALL be drawn as a project row inside the parent's row, listed even with no chat or tab, and SHALL NOT have a row on the first level unless the person pinned it. The parent SHALL have a row even with nothing of its own open, and SHALL open and close with its arrow, remembering the state across reloads. A linked worktree keeps sharing the parent's list of chats (WORKTREE-STD-06).

#### Scenario: A folder of three projects with no chats
- **GIVEN** a project with three merged folders under it, none with a chat
- **WHEN** the person opens its row in the sidebar
- **THEN** the three names SHALL be listed under it and none SHALL be on the first level
- **AND** closing it SHALL hide them

A folder's projects SHALL be listed by their project name, not their directory's. A chat or terminal of a project inside a folder that waits for the person SHALL be listed among the waiting rows, from the list and from a pinned folder. A pinned folder SHALL remember open or closed across reloads. A project whose parent was archived SHALL keep a row, even with no chat.

#### Scenario: A chat inside a folder waits for the person
- **GIVEN** a chat with an open question in a project inside a folder, listed or pinned
- **WHEN** the waiting rows are collected
- **THEN** that chat SHALL be among them

#### Scenario: A pinned folder stays open
- **GIVEN** a pinned folder
- **WHEN** the person opens it and reloads
- **THEN** it SHALL still be open

#### Scenario: The folder is archived
- **GIVEN** a folder with a project that has no chat
- **WHEN** the folder is archived
- **THEN** that project SHALL still have a row

A folder created, renamed or filled from elsewhere SHALL reach a page that is already open, without a reload.

#### Scenario: A folder is created while the page is open
- **GIVEN** an open page whose sidebar shows a project with a chat
- **WHEN** a new project is created elsewhere and that project is merged under it
- **THEN** the folder's row SHALL appear without a reload, with the project inside
- **AND** a change announced while the projects are being read SHALL be read too
