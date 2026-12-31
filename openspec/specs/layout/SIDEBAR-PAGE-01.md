### Requirement: SIDEBAR-PAGE-01: A page's row opens that page on any device

The row of a web page open in a project SHALL open that page, in its project, on every
device, one that has never opened it included. The click SHALL read the same source the
row is drawn from: the tabs the project saved, which the server gives to every device.
What this device has visited before SHALL NOT be needed.

- The page SHALL be a tab of its project. No blank tab SHALL open in its place.
- A page closed on another device SHALL lose its row, and its project SHALL open without it.
- A pinned page whose tab was closed SHALL come back in the project and on the address of
  the record of its close, on every device.
- When nothing knows the page any more, the click SHALL say so in words and open no tab.

#### Scenario: a device that never opened the page
- **GIVEN** an empty browser profile, and a project with two pages open that is closed here
- **WHEN** the row of the second page is clicked
- **THEN** the project SHALL open with that page in front

#### Scenario: closed on another device
- **GIVEN** the row of a page in the column
- **WHEN** the page is closed on another device
- **THEN** its row SHALL go, and the project opened afterwards SHALL not have it

#### Scenario: a page nobody has any more
- **GIVEN** a pinned page with no saved tab, no record of its close and no address
- **WHEN** it is clicked
- **THEN** a notice SHALL say that the page is gone, and no tab SHALL open
