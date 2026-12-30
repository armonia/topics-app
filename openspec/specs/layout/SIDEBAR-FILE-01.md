### Requirement: SIDEBAR-FILE-01: A file open in a project has its row in the column

A file open in a tab of a project, and the log of a process open the same way, SHALL
have a row under the project, as its pages and its terminals do. The row SHALL carry the
name written on the tab. One file SHALL be one row, however many tabs show it: a file and
its diff are the same row, and it stands for the one in front. A tab that is gone,
a preview replaced by another file included, SHALL have no row.

- A click SHALL put that tab in front, whether its project is in front, behind another
  tab, closed, or in another window.
- The row SHALL be the selected one while its tab is the one in front, like every other row.
- The circle and the menu SHALL close the tab with the countdown of the tab's own circle,
  one for both. Text typed and not saved SHALL be kept as when the tab is closed from
  the tab (WINDOW-08). Closing one file SHALL leave the others, a reload included.
- The glyph SHALL be the file's own, without its colour: in the column a colour is a state.
- A file SHALL NOT keep the row of its project in the column: a project that has no other
  reason to be listed is not brought back by a file it had open.
- A file torn off in a window SHALL keep the one row it has there (WINDOW-06).

#### Scenario: a file opened
- **GIVEN** a project open, with a chat
- **WHEN** a file is opened in it
- **THEN** the project's card SHALL have a row with the file's name, and it SHALL be the selected one

#### Scenario: back to a file from elsewhere
- **GIVEN** a file open in a project and another tab in front
- **WHEN** its row is clicked
- **THEN** the file SHALL be in front

#### Scenario: closed from the column
- **GIVEN** two files open in a project
- **WHEN** the circle of one row is pressed and its countdown ends
- **THEN** its tab and its row SHALL be gone, and after a reload the other SHALL still be there

#### Scenario: the project is closed
- **GIVEN** a project closed with a file open, its row still in the column
- **WHEN** the file's row is clicked
- **THEN** the project SHALL open with that file in front
