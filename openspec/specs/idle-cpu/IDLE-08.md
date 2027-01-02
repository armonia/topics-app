### Requirement: IDLE-08 - A window nobody can see paints nothing, even while it is kept awake

While the desktop app is kept awake for an agent's browser page (NATDEL-06) or
for a chat at work (IDLE-09),
WebKit counts the main window as visible whatever covers it. The shell SHALL
tell the page when no part of the window is on screen (screen locked, display
off, fully covered) and when it is again, within a second. A page told so SHALL
paint nothing of the app, SHALL park its animations and SHALL NOT count as looked
at, while its DOM, scroll positions, focus and connections stay as they are.

#### Scenario: The screen is locked while an agent uses a page
- **GIVEN** an agent's browser page holds the app awake
- **WHEN** the screen is locked
- **THEN** the page is told it is unseen and paints nothing
- **AND** the agent's browser page keeps answering
- **WHEN** the screen is unlocked with the window in front
- **THEN** the app is painted again as it was left
