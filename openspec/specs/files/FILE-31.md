### Requirement: FILE-31: The project's folder, from the project's context menu

The right-click menu of a project in the sidebar, as a row and as a pinned tile,
SHALL start with two entries: «Apri cartella», which shows what the project's
folder contains, and «Mostra nel Finder», which selects the folder in its parent.

The second entry SHALL carry the name of the system's file manager: Finder on
macOS, Esplora file on Windows, «gestore file» on Linux.

Both SHALL be offered only where FILE-03 offers its own: the desktop shell on the
machine that runs the server. A failure SHALL be told in a message.

Neither entry SHALL ever start, install or load anything:
- the server SHALL decide on the REAL path, SHALL check again that it is inside the
  project, and SHALL pass that path on, not the written one. A path that cannot be
  resolved, or that leaves the project, SHALL be refused;
- «Apri cartella» SHALL open only a folder that is certainly an ordinary one. A
  folder whose name has a dot after its first letter, or that holds `Contents`,
  `desktop.ini` or `AppRun`, SHALL be selected in its parent instead (on Linux the
  parent is opened). So is an ordinary folder called `sito.armonia.io`: from the
  name alone it cannot be told from a package;
- a file SHALL be refused by «Apri cartella», and only selected by the other entry.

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

#### Scenario: a link to an application
- **GIVEN** a link called `documenti`, inside the project, that leads to an application of the project
- **WHEN** the server is asked to open `documenti`
- **THEN** it SHALL select the application in the Finder, and SHALL NOT launch it

#### Scenario: a link that leaves the project
- **GIVEN** a link inside the project that leads outside it, or nowhere
- **WHEN** the server is asked to open or show it
- **THEN** it SHALL refuse, and nothing SHALL be opened

#### Scenario: a package nobody listed
- **GIVEN** a folder with an extension unknown to the server
- **WHEN** the server is asked to open it
- **THEN** it SHALL select it in its parent
