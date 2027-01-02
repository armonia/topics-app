### Requirement: SIDEBAR-HYDRATE-01: A change made before the server's first answer is kept and saved

A change the person makes to the column before the server has first answered with its
saved state SHALL stay when that answer arrives, and SHALL be saved to the server. This
covers pinning and unpinning, the arrangement of the tiles, the order set by hand, the
open folders and the view.

- The change SHALL be applied on top of the server's answer, not in place of it: what
  another device saved and this one did not touch SHALL remain.
- A pin removed in that time SHALL NOT come back with the answer.
- Nothing SHALL be written to the server before it has answered.
- When the server has nothing saved yet, the change SHALL be saved as well.

#### Scenario: pinned while the answer is on its way
- **GIVEN** a column whose saved state has not arrived yet
- **WHEN** a tab is pinned and the answer then arrives
- **THEN** its tile SHALL stay, and the server SHALL have it among the pins

#### Scenario: unpinned while the answer is on its way
- **GIVEN** two pinned tiles, and a third pinned meanwhile from another device
- **WHEN** one of the two is unpinned before the answer arrives
- **THEN** it SHALL stay removed, and the server SHALL keep the other two

> Tests: `client/src/hooks/useSidebarState.test.ts`, `tests/e2e/sidebar-pinned-tiles.spec.ts`.
