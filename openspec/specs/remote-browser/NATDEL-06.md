### Requirement: NATDEL-06 — A card tab no window shows SHALL get a native page in the background

On a Mac, a browser tool call on a card tab (`task-` context) that has no native
executor SHALL ask the desktop app of that machine to mount the page before it
runs. The main window SHALL open the view off-screen, keep WebKit treating it as
visible while the app is behind other windows or the screen is locked, and
register as the context's executor, without putting anything on screen. When no
app answers in time the call SHALL run on the server's headless page as before,
and the next calls SHALL NOT wait again for a while. A background executor SHALL
NOT count as an attached pane. A real pane SHALL take over from it and adopt the
same page; closing that pane SHALL NOT close the page, and the background
executor SHALL register again. An untouched background page SHALL be let go, and
only a few SHALL live at once. The main
window's own page SHALL NOT be suspended while the app is in the background: a
suspended page never receives the request, so nothing would be hosted.

#### Scenario: Topics is in the background
- **GIVEN** a Mac with Topics running behind other windows and a card drawer closed
- **WHEN** the agent evaluates the user agent and the visibility state on the card tab
- **THEN** the answer is a WKWebView user agent and `visible`

#### Scenario: the main window stays awake to hear the request
- **GIVEN** the desktop app behind other windows with the screen locked
- **WHEN** the server asks it to host a card tab
- **THEN** the main window receives the request and hosts the page

#### Scenario: the person opens and closes the tab
- **GIVEN** a card tab hosted in the background
- **WHEN** a pane mounts it and is then closed
- **THEN** the page is not reloaded or closed and the agent can still drive it

#### Scenario: no desktop app answers
- **GIVEN** an app that does not know how to host the page
- **WHEN** the agent calls a browser tool on a card tab
- **THEN** the call runs on the headless page
