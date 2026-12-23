### Requirement: TRAY-MENU-02 - The tray reads system settings without starting programs

On macOS the desktop app SHALL read the system appearance and the time zone for its tray strip and menu inside its own process, and SHALL NOT start a program for them: its threads run at background priority, and on a loaded Mac a child they start stays half started for seconds, which stalls every program that lists processes. A change of appearance or zone SHALL be seen without restarting the app. An appearance that is missing or unreadable SHALL count as light.

MISURA: `cargo test --lib mac_settings` on macOS (the job «Tauri macOS check»), which writes a preference from another process and reads it back.

#### Scenario: the Mac turns dark while the app runs
- **GIVEN** the app running on a Mac in the light appearance
- **WHEN** the appearance is switched to dark
- **THEN** the next poll SHALL draw the strip for a dark menu bar

#### Scenario: the key is not set
- **GIVEN** no `AppleInterfaceStyle` in the global preferences
- **THEN** the strip SHALL be drawn for a light menu bar
