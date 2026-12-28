### Requirement: BROWSER-GROUND-01 — A pane never shows an empty page before the page

A native browser pane SHALL be created at the size of its cell. Until its first
page arrives the pane SHALL show the app's own ground, in the theme's colour, and
SHALL say where it is going when the wait can be felt. A page with no background
of its own SHALL still be drawn on white once it arrives.

#### Scenario: opening a page on macOS
- **GIVEN** a browser pane opened on an address
- **WHEN** the page has not arrived yet
- **THEN** no part of the pane SHALL be white
- **AND** the page's first drawing SHALL fill the cell

#### Scenario: a page that takes its time
- **GIVEN** a pane whose server has not answered
- **WHEN** the wait goes past a third of a second
- **THEN** the pane SHALL name the address it is opening

#### Scenario: a page without a background
- **GIVEN** a page that sets no background colour
- **WHEN** it is drawn
- **THEN** its ground SHALL be white
