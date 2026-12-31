### Requirement: TAB-SYNC-04: Every close the server stores has its place in the history

The server SHALL store each close of a tab in `pane-store-v2` with its `server_seq`,
whoever wrote it: an archive, a move into a project, a renamed folder, a restart, or
an old client that sent the close without one. A new close SHALL NOT keep the seq of
an older one, and a close that is taken back SHALL leave no seq behind.

- a tab opened again after the close SHALL stay open in every window;
- a tab opened before the close SHALL go away in every window;
- a write that only carries an old close along SHALL NOT date it again.

#### Scenario: a tab opened again
- **GIVEN** a chat archived by the server, then taken back and opened in one window
- **WHEN** another write reaches the windows
- **THEN** the tab SHALL stay open, and no other tab SHALL take the focus

#### Scenario: a second close
- **GIVEN** a tab closed once, opened again, and closed by the server
- **WHEN** a window that still holds the tab reads the row
- **THEN** the tab SHALL be gone from that window
