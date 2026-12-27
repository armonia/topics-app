### Requirement: NATDEL-07 — A native page that exists SHALL be woken and waited for, never navigated

A browser tool call whose native page has no socket (at rest after its turn, or
asleep) SHALL ask the desktop app for that page and wait for it to register
again. It SHALL NOT announce an address or navigate the page: what was typed in
it stays. Only a context with no page at all SHALL get the opening sequence.

The order to mount a chat's page SHALL NOT move a sheet that already has an
address, and the address a closed page is rebuilt from SHALL be the one the
chat's window last saved, before the one of the last `open_browser_pane`.

A pane that dropped while its agent's turn runs SHALL be asked to stay awake.
While anything is held, the main window SHALL NOT answer to window occlusion, so
that a page suspended on a locked screen runs again; the last release SHALL
restore it.

#### Scenario: a field half filled, the turn over
- **GIVEN** a chat's page at rest with text typed in a field
- **WHEN** its agent evaluates something on it
- **THEN** the same page answers, with the same text, and nothing was navigated

#### Scenario: the server's address is older than the page
- **GIVEN** a chat window whose sheet is on an address the server does not know
- **WHEN** the server orders that page mounted
- **THEN** the sheet keeps its address

#### Scenario: a pane that dropped
- **GIVEN** a mounted pane whose socket dropped while its agent's turn runs
- **WHEN** the agent calls a browser tool
- **THEN** the app is told to stay awake and the call waits for the pane
