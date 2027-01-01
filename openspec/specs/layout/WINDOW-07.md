### Requirement: WINDOW-07: A torn-off window has a button to bring its tab back

At the top right of a torn-off window a "Riporta" button SHALL move the tab in front
to the main window, as the entry of the tab's menu does. The main window and the
window of a user's group SHALL NOT have it.

#### Scenario: one of two tabs
- **GIVEN** a torn-off window with two tabs
- **WHEN** the user presses "Riporta"
- **THEN** the tab in front SHALL be in the main window, and the other SHALL stay

#### Scenario: pressed before the window has read the server
- **GIVEN** a torn-off window just opened, drawn from the local copy, with a chat of a project
- **WHEN** the user presses "Riporta" and the window's first read of the server, older than the press, arrives after it
- **THEN** the chat SHALL be in its project and in the sidebar of the main window
