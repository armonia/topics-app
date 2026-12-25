### Requirement: TOPIC-BROWSER-06 — An agent's page belongs to its chat, on screen or not

A page an agent opens SHALL go into the window of its chat, minimized, also when that
chat is not on screen; a sub-agent's page SHALL go into the parent chat's window. A
standalone pane SHALL be created only for a page that belongs to no chat, card or
project, or on a viewport with no chat window (phones stay with a tab). A page saved
both as a layout pane and as a sheet when the app loads SHALL be left only as a sheet,
without reloading, unless the pane is the focused one; a pane that appears later is a tab
another device opened and SHALL be left alone. A viewport under 768 px SHALL never drop
its tab because the page was filed as a sheet elsewhere; a page a person took back
into the window SHALL leave that tab, as TOPIC-BROWSER-01 asks. Closing the page from the agent,
or archiving the chat or the sub-agent that owns it, SHALL remove the sheet.

On the desktop app, a page filed for a chat that is not on screen SHALL keep a native view
mounted off screen, so the agent drives the same page the person will see and not the
server's invisible browser; the chat SHALL adopt that view without reloading. A sidebar
chat row SHALL count the pages of its window and list them once opened, like its
sub-agents and cards. A login wall on such a page SHALL open its chat first.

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

#### Scenario: the pages under the chat in the sidebar
- **WHEN** an agent opens a page in a chat nobody is showing
- **THEN** that chat's row shows the page count, and pressing the listed page opens the chat on it

#### Scenario: a login wall in a chat off screen
- **WHEN** `request_login` reaches a page filed in a chat that is not on screen
- **THEN** the main window opens that chat and brings the page forward

#### Scenario: a page already doubled
- **GIVEN** a browser pane not in focus whose page is also a sheet of its chat
- **WHEN** the app loads
- **THEN** only the sheet remains
