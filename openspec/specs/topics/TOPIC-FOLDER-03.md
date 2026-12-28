### Requirement: TOPIC-FOLDER-03 - Folders of the person organise the sidebar

A folder SHALL be an entity of its own (name, colour, icon, parent, position) with no directory on disk, separate from the merged-board link. It SHALL hold projects and chats with no project, at most two folder levels deep, never inside itself; the server SHALL refuse the rest. "New folder" and "Move to…" SHALL be in the menu of a project and of a folder, and a row or folder SHALL also be draggable; every move SHALL offer Undo. Order and open or closed SHALL be stored on the server. A pinned project SHALL also show in its folder. A closed folder SHALL say how many of its chats wait for an answer and how many work, all levels summed. Deleting a folder SHALL move what it holds one level up. Command K SHALL find a folder and say which folder a project is in. The name given to a project SHALL be shown everywhere. The old container projects (a directory holding only README.md, no git, no chat, no card, with projects under it) SHALL become folders once, leaving the directories on disk.

#### Scenario: Created from a menu
- **WHEN** the person picks "New folder" on a project and names it
- **THEN** a folder holding that project SHALL appear and no project SHALL be registered

#### Scenario: A third level
- **WHEN** a folder is created or moved where it would be at the third level
- **THEN** it SHALL be refused

#### Scenario: Another device
- **GIVEN** a folder ordered by hand and closed
- **WHEN** another browser opens the sidebar
- **THEN** it SHALL show the same order, closed

#### Scenario: Deleted
- **WHEN** a folder is deleted
- **THEN** its projects SHALL remain, one level up
