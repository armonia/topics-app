### Requirement: TOPIC-FOLDER-02 - Projects are dragged in and out of a folder

Dragging a project row onto a folder (its row, a row inside it or its pinned tile) SHALL merge that project under it. Dragging a project of a folder elsewhere on the sidebar, outside the pinned section, SHALL detach it and open it, so it keeps a row. Dropping on a plain project SHALL NOT create a folder.

#### Scenario: Out and back in
- **GIVEN** a folder with a project inside
- **WHEN** the person drags that project outside the folder, then back onto it
- **THEN** it SHALL leave the folder and then return inside it

A project whose only children are linked worktrees is not a folder.

#### Scenario: Dropped on a project with only a worktree
- **GIVEN** a project with a linked worktree merged under it and nothing else
- **WHEN** another project is dropped on it
- **THEN** nothing SHALL be merged
