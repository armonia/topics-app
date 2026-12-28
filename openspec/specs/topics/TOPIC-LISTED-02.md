### Requirement: TOPIC-LISTED-02 - A sub-agent's chat keeps the tab the person opened when no parent row shows it

A sub-agent's chat SHALL lose its saved tab at load only while its parent has a row that does not depend on that tab: the parent is not archived and it has a tab of its own (chat or terminal), a closed row, the row of a project (TOPIC-LISTED-01), a place under the agents' row, or a parent of its own with such a row. Any other sub-agent's chat, and one that holds a project's row, SHALL keep its tab across a reload, a project window mounted again and a snapshot from another device, like a person's chat. The sidebar SHALL NOT nest a chat or a terminal under an archived parent, unless archived rows are shown or the parent is pinned: it SHALL have a row of its own. A new sub-agent SHALL NOT open a tab by itself.

#### Scenario: The tab of a sub-agent that holds a project survives a reload
- **GIVEN** a sub-agent that created a project, its tab opened by the person
- **WHEN** the window reloads
- **THEN** the tab SHALL still be open, and the sidebar SHALL show its row as open

#### Scenario: The parent was archived
- **GIVEN** a sub-agent's chat in a project, its tab open, whose parent chat is archived
- **WHEN** the window reloads
- **THEN** the tab and its row in the project SHALL still be there

#### Scenario: The parent is alive with its tab closed
- **GIVEN** a sub-agent's chat with its tab open, whose parent chat is not archived and has neither a tab nor a closed row
- **WHEN** the window reloads
- **THEN** the tab SHALL still be open, and the sidebar SHALL still show the chat under its parent

#### Scenario: The parent has a tab
- **GIVEN** a sub-agent's chat with a saved tab, whose parent's tab is open
- **WHEN** the window loads
- **THEN** the tab SHALL be closed, and the chat SHALL stay under its parent

#### Scenario: A terminal sub-agent outlives the chat that opened it
- **GIVEN** a running terminal opened by a chat
- **WHEN** the chat is archived
- **THEN** the terminal SHALL have a row of its own in the sidebar
