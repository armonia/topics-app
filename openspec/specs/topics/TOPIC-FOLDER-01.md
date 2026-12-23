### Requirement: TOPIC-FOLDER-01 - A project with folders of its own under it is a folder in the sidebar

A project merged (`accorpa`) under another whose folder exists and is not a linked git worktree SHALL be drawn as a project row inside the parent's row, listed even with no chat or tab, and SHALL NOT have a row on the first level unless the person pinned it. The parent SHALL have a row even with nothing of its own open, and SHALL open and close with its arrow, remembering the state across reloads. A linked worktree keeps sharing the parent's list of chats (WORKTREE-STD-06).

#### Scenario: A folder of three projects with no chats
- **GIVEN** a project with three merged folders under it, none with a chat
- **WHEN** the person opens its row in the sidebar
- **THEN** the three names SHALL be listed under it and none SHALL be on the first level
- **AND** closing it SHALL hide them
