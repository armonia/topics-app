### Requirement: WORKTREE-FULL-DISK-01 - A full disk offers the way to the removed folders

When the disk floor holds the queue and the admission carries what Topics' own Trash takes
(`removedFoldersGB`, KANBAN-FULL-DISK-01), the popover of the load gauge and the board settings SHALL each show
one button with that size, written as the Settings section writes sizes, that opens Settings on «Removed folders»
(`agents/removedFolders`); the popover or the board settings it was pressed in SHALL close. The board settings SHALL show it once, whichever sentence wins there. Without the
number, or held by anything else, there SHALL be no button.

#### Scenario: a full disk with removed folders
- **GIVEN** a queue held by the disk floor and 4.2 GB in Topics' own Trash
- **WHEN** the person presses the button in the gauge popover or in the board settings
- **THEN** Settings SHALL open on «Removed folders»

#### Scenario: a full disk with nothing removed
- **THEN** there SHALL be no button

> Tests: `client/src/components/Board/dispatchLoad.test.ts`; `tests/e2e/board-dispatch-load-gauge.spec.ts`.
