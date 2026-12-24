### Requirement: TOPIC-BROWSER-06 — An agent's page belongs to its chat, on screen or not

A page an agent opens SHALL go into the window of its chat, minimized, also when that
chat is not on screen; a sub-agent's page SHALL go into the parent chat's window. A
standalone pane SHALL be created only for a page that belongs to no chat, card or
project, or on a viewport with no chat window (phones stay with a tab). A page saved
both as a layout pane and as a sheet SHALL be left only as a sheet, without reloading,
unless the pane is the focused one. Closing the page from the agent SHALL remove the
sheet.

#### Scenario: the chat is not on screen
- **GIVEN** a chat, with or without a project, that no window is showing
- **WHEN** its agent opens a page and no pane attaches
- **THEN** the chat's window holds it minimized and no pane is created

#### Scenario: a sub-agent opens and closes a page
- **WHEN** a sub-agent calls `open_browser_pane` and later `close_browser_pane`
- **THEN** the parent chat's window gains the sheet and then loses it

#### Scenario: phone
- **WHEN** the same frame reaches a viewport under 768 px
- **THEN** the page follows the pane road

#### Scenario: a page already doubled
- **GIVEN** a browser pane not in focus whose page is also a sheet of its chat
- **WHEN** the app loads
- **THEN** only the sheet remains
