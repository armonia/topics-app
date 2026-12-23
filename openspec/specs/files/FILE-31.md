### Requirement: FILE-31: The project's folder, from the project's context menu

The right-click menu of a project in the sidebar, as a row and as a pinned tile,
SHALL start with two entries: «Apri cartella», which shows what the project's
folder contains, and «Mostra nel Finder», which selects the folder in its parent.

The second entry SHALL carry the name of the system's file manager: Finder on
macOS, Esplora file on Windows, «gestore file» on Linux.

Both SHALL be offered only where FILE-03 offers its own: the desktop shell on the
machine that runs the server. A failure SHALL be told in a message.

`open` on something that is not a folder SHALL be refused by the server, and on a
macOS application bundle it SHALL select it, never launch it.

#### Scenario: desktop app on this Mac
- **GIVEN** the desktop app connected to the server of the same machine
- **WHEN** the user right-clicks a project and chooses «Apri cartella»
- **THEN** the server SHALL open that project's folder in the Finder

#### Scenario: phone or browser
- **GIVEN** a web client
- **WHEN** the user opens a project's context menu
- **THEN** neither entry SHALL be there

#### Scenario: the folder is gone
- **GIVEN** a project whose folder was moved or deleted
- **WHEN** the user chooses either entry
- **THEN** a message SHALL say it could not be shown
