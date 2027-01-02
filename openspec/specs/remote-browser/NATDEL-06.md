### Requirement: NATDEL-06 — A card tab or a chat no window shows SHALL get a native page in the background

On a Mac, a browser tool call on a card tab (`task-` context) that has no native
executor SHALL ask the desktop app of that machine to mount the page before it
runs. The main window SHALL open the view off-screen, keep WebKit treating it as
visible while the app is behind other windows or the screen is locked, and
register as the context's executor, without putting anything on screen. A
background executor SHALL NOT count as an attached pane.

A chat's browser tool call with no native executor and no pane attached SHALL
ask in the same way. The page SHALL be born as a page filed in that chat's
window (a sub-agent's in its parent's), so the chat adopts it when opened, moved
and not reloaded. `open_browser_pane` SHALL wait for it before it navigates.

For a page the app SHALL be kept awake only from a request to its release, never
by a setting of the window. The one other reason to keep it awake is a chat at
work (IDLE-09), which ends with the work. The request and the release SHALL reach the app's shell
and not its page, which is suspended in the background; when that connection
ends every hold SHALL end. When the agent's turn ends the page SHALL count as
unused, under the rule of TOPIC-BROWSER-06: it closes at once, or stays up to ten
minutes with text typed in it, without keeping the app awake; a turn that starts
again meanwhile SHALL find the same page, not reloaded. The page SHALL be let go
at once when its tab closes or its card is archived, and when the view is closed
for any reason, a reload included. A real pane SHALL take over from it and adopt the same
page; closing that pane SHALL NOT close the page, and the background executor
SHALL register again and hold again.

A mounted pane may be on a locked screen. While a turn of its agent runs, the app
SHALL be kept awake for a real pane too, from the agent's browser calls; the
turn's end SHALL end that hold without closing the pane or its page. With no turn
running a real pane SHALL NOT keep the app awake.

A page that does not answer in time SHALL run on the server's headless page as
before, and only that page SHALL NOT be waited for again for a minute. Only one
desktop app SHALL be asked, and a second live background executor SHALL be
refused. A page hosted off screen SHALL NOT make the window count as looked at.
Card tabs and the pages of chats not on screen (TOPIC-BROWSER-06) SHALL be hosted
the same way, under one rule of use and one cap. While a page is active in the
background, the row of the chat whose agent uses it, or its card on the board,
SHALL say so with the site's name, and so SHALL the panel over that chat's
composer (CHAT-WORK-02); a chat SHALL say it for the cards it opened too. The
sign SHALL open the page, and SHALL not give way to the row's other counts.

#### Scenario: Topics is in the background
- **GIVEN** a Mac with Topics running behind other windows and a card drawer closed
- **WHEN** the agent evaluates the user agent and the visibility state on the card tab
- **THEN** the answer is a WKWebView user agent and `visible`

#### Scenario: no agent page
- **GIVEN** the desktop app hidden, no agent using a browser and no chat at work
- **WHEN** time passes
- **THEN** nothing keeps the app awake

#### Scenario: the agent is done
- **GIVEN** a card tab hosted in the background with nothing typed in it
- **WHEN** the agent's turn ends, or the card is archived whatever is typed
- **THEN** the page is closed and the app may sleep, at once

#### Scenario: a form left halfway
- **GIVEN** a card tab hosted in the background with a form half filled
- **WHEN** the agent ends its turn to ask the person something
- **THEN** the page stays for ten minutes, the app may sleep, and the next turn finds the form as it was

#### Scenario: one page does not come
- **GIVEN** two card tabs, one of which never registers
- **WHEN** agents call a browser tool on both
- **THEN** the other one is hosted as usual

#### Scenario: two desktop apps
- **GIVEN** a second desktop app open on the same Mac
- **WHEN** the server asks for a page
- **THEN** only the first app hosts it, and the second cannot take its commands

#### Scenario: the person opens and closes the tab
- **GIVEN** a card tab hosted in the background
- **WHEN** a pane mounts it and is then closed
- **THEN** the page is not reloaded or closed and the agent can still drive it

#### Scenario: no desktop app answers
- **GIVEN** an app that does not know how to host the page
- **WHEN** the agent calls a browser tool on a card tab
- **THEN** the call runs on the headless page

#### Scenario: a pane on a locked screen
- **GIVEN** a Mac with its screen locked and a chat or card tab whose pane is mounted
- **WHEN** its agent makes browser calls during a turn
- **THEN** the app is kept awake until the turn ends, and the pane stays as it was

#### Scenario: a chat at night
- **GIVEN** a Mac with its screen locked and a chat no window shows
- **WHEN** its agent opens a browser page
- **THEN** the navigation goes to a WKWebView page filed in that chat's window
