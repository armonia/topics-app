### Requirement: PROJECT-NAME-01 — A registered project reads with its name everywhere

A project that has a row in `projects` SHALL read with its registered name, not
its folder's, wherever the app names a project: the sidebar row, the window's
title, the phone's title, a dragged tab, the history, the messages between
sessions, the bell and the search. All of them SHALL take the name from one
source. A folder with no row, and any folder before the list is known, SHALL
read with the folder's name. The last known names SHALL be kept on the device,
so the first frame after a reload already reads them. A rename SHALL reach every
open window without a reload. A checkout folded under another project SHALL keep
tagging its rows with its own folder's name.

#### Scenario: a renamed project
- **GIVEN** a registered project whose name differs from its folder
- **THEN** the row, the titles, the history and the search read the name, and none reads the folder

#### Scenario: reload before the list arrives
- **WHEN** the app is reloaded and the project list is still on its way
- **THEN** no frame reads the folder's name

#### Scenario: renamed from elsewhere
- **WHEN** another window renames the project
- **THEN** this one reads the new name without a reload

#### Scenario: a folder with no row
- **THEN** it reads with the folder's name
