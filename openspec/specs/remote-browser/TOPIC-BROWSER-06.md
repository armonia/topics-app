### Requirement: TOPIC-BROWSER-06 — An agent's page belongs to its chat, on screen or not

A page an agent opens SHALL go into the window of its chat, minimized, also when that
chat is not on screen; a sub-agent's page SHALL go into the parent chat's window. A
standalone pane SHALL be created only for a page that belongs to no chat, card or
project, or on a viewport with no chat window (phones stay with a tab). A page saved
both as a layout pane and as a sheet when the app loads SHALL be left only as a sheet,
without reloading, but not while a layout is showing the pane, focused or not: it waits
until the pane is hidden, and on the desktop app its view then stays mounted off screen; a pane that appears later is a tab
another device opened and SHALL be left alone. A viewport under 768 px SHALL never drop
its tab because the page was filed as a sheet elsewhere; a page a person took back
into the window SHALL leave that tab, as TOPIC-BROWSER-01 asks. Closing the page from the agent,
or archiving the chat or the sub-agent that owns it, SHALL remove the sheet.

On the desktop app, a page filed for a chat that is not on screen SHALL keep a native view
mounted off screen, so the agent drives the same page the person will see and not the
server's invisible browser; the chat SHALL adopt that view without reloading. Such a view
SHALL be let go once its page has been unused for a minute (no turn open on its chat,
nothing loading, no device mirroring it; a page with text typed in any form, login or not,
waits up to ten minutes), and mounted again, on the address its sheet has now, when the chat
works again. Past six views the oldest unused one SHALL be let go; pages in use or waiting
with typed text SHALL NOT be, even over six. A signal of use on for four hours without a
break SHALL count as stuck: the page is then unused, and only a new turn mounts it again. A chat shown in another window SHALL
release its views here, so one window drives each page. A sidebar
chat row SHALL count the pages of its window and list them once opened, like its
sub-agents and cards; a page with no title is named by its site. A login wall on such a page SHALL open its chat first.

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
- **GIVEN** a browser pane no layout is showing whose page is also a sheet of its chat
- **WHEN** the app loads
- **THEN** only the sheet remains

#### Scenario: the doubled page is beside the one in focus
- **GIVEN** a doubled pane visible in a layout without focus
- **WHEN** the app loads
- **THEN** the pane stays until it is hidden, and its page is not reloaded then

#### Scenario: more pages in use than the cap
- **WHEN** a seventh page is filed off screen and the other six are in use
- **THEN** all seven stay mounted

#### Scenario: a seventh page while a login is typed halfway
- **GIVEN** six pages off screen, none in use, the oldest with a login typed halfway
- **WHEN** a seventh page is filed off screen
- **THEN** the login stays and the oldest page with nothing typed is let go

#### Scenario: text typed in a form
- **WHEN** a page with text typed in a form that is not a login goes unused
- **THEN** its view stays for ten minutes instead of one

#### Scenario: back on the current address
- **GIVEN** a page opened on one address, taken to another and let go while unused
- **WHEN** its chat works again
- **THEN** the page is mounted on the second address

#### Scenario: a signal of use that never goes off
- **WHEN** a page's chat looks at work for four hours without a break
- **THEN** its view is let go like an unused one, and a new turn mounts it again
