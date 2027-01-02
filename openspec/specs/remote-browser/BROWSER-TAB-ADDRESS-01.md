### Requirement: BROWSER-TAB-ADDRESS-01: The tab says the page and its address

The window's title, when it is a browser, and the active browser tab of a strip SHALL say
the name of the page and, beside it in the secondary colour, its address. The tabs that
are not active say their name only. The room is the tab's own, not the window's: as it
gets narrower the address SHALL be cut first and then go, and only then SHALL the name be
cut. A page with no name says its address, once. An address that says what the name
already says SHALL NOT be written.

In a strip the address SHALL ask for no width: the tab is as wide as its name, never under
200 px (`LAYOUT-TABS-01`), and the address takes what the name leaves. So a change of tab
moves no width.

While the address is edited (TABSHEET-01) the two change places: the address SHALL take
the full colour and the name the secondary one. The words SHALL NOT move, and the tab
SHALL widen over its neighbours without moving them.

#### Scenario: room for both
- **GIVEN** a page with a name, as the title of a wide window
- **THEN** the name and the address are both whole, the address in the quieter colour

#### Scenario: less room
- **WHEN** the window gets narrower
- **THEN** the name is never cut while any of the address shows

#### Scenario: said once
- **GIVEN** a page whose name is its own host
- **THEN** no address is written beside it

#### Scenario: being edited
- **GIVEN** the title of a window writing a page's name and address
- **WHEN** the address is clicked
- **THEN** it is a field with the same x, the same y and the same size, in the full colour, and the name is in the quieter one
