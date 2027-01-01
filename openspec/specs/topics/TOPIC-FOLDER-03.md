### Requirement: TOPIC-FOLDER-03 - Folders of the person organise the sidebar

A folder SHALL be an entity of its own (name, colour, icon, parent, position) with no directory on disk, separate from the merged-board link. It SHALL hold projects and chats with no project, at most two folder levels deep, never inside itself; the server SHALL refuse the rest. "New folder" and "Move to…" SHALL be in the menu of a project and of a folder, and a row or folder SHALL also be draggable; every move SHALL offer Undo. Order and open or closed SHALL be stored on the server. A pinned project SHALL also show in its folder. A folder SHALL say how many of the rows inside have something for the person (they ask, they are to read, they failed) and how many work, the same numbers its projects and chats say of theirs, and the sub-agents, pages and cards inside it, all levels summed, shut and open (LAYOUT-47). A folder's row SHALL have the shape of a project's (LAYOUT-47, LAYOUT-48): the arrow first, its one state after the name, the counts in round pills; closed it SHALL wear the colour of the most urgent state inside, open it SHALL stay plain and keep the number. An open folder SHALL be drawn as one card around everything it holds, a folder inside a folder included, on a light wash of the folder's own colour (plain grey with none), lighter for a colour close to amber or red, so a row that asks or is in error SHALL stay off it; shut, it SHALL have no ground. A project open outside a folder SHALL take the colour of its icon the same way. A chat filed directly in a folder SHALL be drawn as the sibling of the projects beside it, at both levels: the same box, left edge and width, its name on the column of a project's with no icon, and the ground of an open tab only while it is open. A new folder SHALL be offered a colour already picked, the one its neighbours use least, never amber or red, which are states of a row; the person SHALL be able to change it or take it away. A folder's icon SHALL be picked among drawings and the real icons of the projects it holds at any level; one whose project or icon is gone SHALL show the plain folder. Deleting a folder SHALL move what it holds one level up. Command K SHALL find a folder and say which folder a project is in. The name given to a project SHALL be shown everywhere. The old container projects (a directory holding only README.md, no git, no chat, no card, with projects under it) SHALL become folders once, leaving the directories on disk. That conversion SHALL close their windows, pass their pin to the folder, keep their visibility, and first keep a copy of projects, pins and windows to go back to. A folder SHALL be seen by the rule of a project (organisation, owner, private), and a private folder SHALL hide what is inside it. A folder SHALL be pinnable, its pin a shortcut that opens it, and Command K or that shortcut SHALL open a shut column to show it.

#### Scenario: Created from a menu
- **WHEN** the person picks "New folder" on a project and names it
- **THEN** a folder holding that project SHALL appear and no project SHALL be registered

#### Scenario: A colour is already picked
- **GIVEN** a folder made without touching its colour
- **WHEN** a second folder is made beside it, the colour untouched too
- **THEN** both SHALL have a colour, not the same one

#### Scenario: An icon of its own
- **GIVEN** a folder holding a project that ships an icon
- **WHEN** the person picks that icon, or a drawing, in the folder's dialog
- **THEN** the folder SHALL wear it in the column, in a pinned tile and in "Move to…"

#### Scenario: Open folders wrap what they hold
- **GIVEN** a folder with a project and an open folder inside
- **WHEN** both folders are open
- **THEN** each SHALL paint one card around its header and all its rows
- **AND** the pills and times at the end of the rows SHALL stand on one line, whatever the depth
- **AND** shutting the inner one SHALL leave its header on its card, where it was (TOPIC-FOLDER-04)
- **AND** each card SHALL be washed with its own folder's colour, and one with no colour SHALL be grey

#### Scenario: A chat between two projects
- **GIVEN** an open folder holding a project, a chat with no project and a project, in this order
- **WHEN** the person looks at the column, on a desktop or a phone
- **THEN** the chat's row SHALL start and end where the two projects' rows do, its name on theirs
- **AND** a chat inside one of those projects SHALL stay one step further in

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

#### Scenario: A converted container with its window open
- **GIVEN** a container project pinned and open in a window on a device
- **WHEN** it becomes a folder
- **THEN** that device SHALL show the folder, pinned in the same place, and no row of the old project

#### Scenario: A private folder
- **WHEN** someone who is not its owner reads or writes the folders
- **THEN** a private folder and what is inside it SHALL give no name, no row and no write

#### Scenario: Found with the column shut
- **WHEN** the person presses Enter on a folder in Command K with the column closed or on a phone
- **THEN** the column SHALL open on that folder
