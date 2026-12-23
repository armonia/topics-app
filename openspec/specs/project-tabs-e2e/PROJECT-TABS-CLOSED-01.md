### Requirement: PROJECT-TABS-CLOSED-01 — A project tab the user closed does not reopen for a new agent chat

The system SHALL NOT reopen a project tab the user closed when a chat is created in that project by an agent; the chat SHALL appear in the sidebar. A tab never closed MAY open as before, and a click on the chat SHALL always reopen the tab.

#### Scenario: Agent chat in a project whose tab was closed
- **GIVEN** a project whose tab the user closed
- **WHEN** an agent creates a chat in that project through the API
- **THEN** no `project:` pane is added to the pane store within 5 seconds
- **AND** clicking the chat in the sidebar reopens the project tab
