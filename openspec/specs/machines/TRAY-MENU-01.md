### Requirement: TRAY-MENU-01 - The tray menu is as wide as its cards

On macOS the drop-down menu of the tray SHALL be exactly as wide as its cards (`MENU_W`, 540 points), whatever its native rows say: no row SHALL widen it and nothing SHALL be left empty on the right of the cards. Every tab stop SHALL come from that one width less what AppKit puts around a row's text. The cells of a table SHALL end on their stop on Intel and on Apple Silicon, so the width does not follow the numbers. Every character of a row, its icons included, SHALL carry the stops of its table. A name, an event title or a label too long for its room SHALL be shortened with an ellipsis; the summary under a table's heading SHALL wrap and lose no word.

MISURA: `cargo test --lib tray_menu` on macOS (the job «Tauri macOS check»), which measures a real `NSMenu` that is never shown.

#### Scenario: eleven projects held by the plan
- **GIVEN** eleven quiet projects, all braked
- **THEN** the menu SHALL be 540 points wide and the summary SHALL take two lines

#### Scenario: a calendar event with a long title
- **GIVEN** the next event has a title of 80 characters
- **THEN** the menu SHALL be 540 points wide
