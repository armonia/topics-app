### Requirement: TOPIC-LISTED-02 - A sub-agent's chat keeps the tab the person opened when no parent row shows it

A sub-agent's chat SHALL lose its saved tab at load only while its parent draws a row for it: the parent is a terminal, or a chat that is in the list and not archived, and the sub-agent does not hold a project's row (TOPIC-LISTED-01). Any other sub-agent's chat SHALL keep its tab across a reload, a project window mounted again and a snapshot from another device, like a person's chat. The sidebar SHALL NOT nest a chat under an archived parent, unless archived rows are shown or the parent is pinned: with its tab open or something unread the chat SHALL have its row in its project. With neither, a finished sub-agent whose parent is archived SHALL NOT get a row. A new sub-agent SHALL NOT open a tab by itself.

#### Scenario: The tab of a sub-agent that holds a project survives a reload
- **GIVEN** a sub-agent that created a project, its tab opened by the person
- **WHEN** the window reloads
- **THEN** the tab SHALL still be open, and the sidebar SHALL show its row as open

#### Scenario: The parent was archived
- **GIVEN** a sub-agent's chat in a project, its tab open, whose parent chat is archived
- **WHEN** the window reloads
- **THEN** the tab and its row in the project SHALL still be there

#### Scenario: The parent is on screen
- **GIVEN** a sub-agent's chat that sits under its parent's row, with a saved tab
- **WHEN** the window loads
- **THEN** the tab SHALL be closed, and the chat SHALL stay under its parent
