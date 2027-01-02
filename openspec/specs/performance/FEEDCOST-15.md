### Requirement: FEEDCOST-15 - A row of the file tree far from the view is its name and its place

A folder may open with a thousand rows, and the tree of every project open stays in
the page. A row far from what the person sees SHALL keep its place, its height, its
name and its path, and SHALL NOT carry its icon nor the commands shown by a hover. It
SHALL be completed before it comes into view. The selected row, the one under the
keyboard and the one being renamed SHALL always be whole. In a tab that is not shown
the rows SHALL stay as they were.

#### Scenario: a folder with a thousand entries
- **GIVEN** a project whose folder holds a thousand entries
- **WHEN** its tree opens
- **THEN** the rows in view have their icon and their commands
- **AND** the last row has its name and its place, and no icon

#### Scenario: scrolling to the end
- **GIVEN** the same tree
- **WHEN** the person scrolls to its end
- **THEN** the last row has its icon, and the tree is as tall as before
