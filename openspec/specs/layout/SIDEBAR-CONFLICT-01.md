### Requirement: SIDEBAR-CONFLICT-01: Two devices that change the column together keep both changes

When the server refuses a save of the column because another device has written meanwhile,
the client SHALL read the server's state again and apply on top of it what the person did
here and the server does not have yet, then save.

- A pin removed here, or a folder closed here, SHALL NOT come back.
- A pin made, or a folder opened, on the other device SHALL remain.
- Arranging the tiles here SHALL still hold; not arranged here, they SHALL be as the other
  device left them.
- A change made while the state is being read again SHALL be kept too.
- If the state cannot be read again, nothing SHALL be written over it: the change SHALL be
  saved with the next one.

#### Scenario: one device pins while the other unpins
- **GIVEN** two devices with the same tile pinned
- **WHEN** one pins another tab and the other, not knowing it yet, removes the tile
- **THEN** the server SHALL have the new tile and not the removed one, and so SHALL the device that removed it

> Tests: `client/src/hooks/useSidebarState.conflict.test.ts`, `client/src/hooks/useSidebarState.test.ts`, `tests/e2e/sidebar-pinned-tiles.spec.ts`.
