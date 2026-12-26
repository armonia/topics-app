### Requirement: TRAY-MENU-02 - The tray reads the Mac without starting programs

On macOS the desktop app SHALL read the system appearance and the time zone for its tray strip and menu inside its own process, and SHALL take the CPU of each process for the menu's table from the service (`/api/mac/cpu`), and SHALL NOT start a program for any of them while the service has that route: its threads run at background priority, and on a loaded Mac a child they start stays half started for seconds, which stalls every program that lists processes. A change of appearance or zone SHALL be seen without restarting the app. An appearance that is missing or unreadable SHALL count as light. The CPU SHALL include the processes of other users. With a service that has no `/api/mac/cpu` (404) the app SHALL keep reading it with `ps`; when the read fails it SHALL keep the last numbers.

MISURA: on macOS (the job «Tauri macOS check»), `cargo test --lib mac_settings`, which writes a preference from another process and reads it back, and `cargo test --lib tray_menu`, which checks that the menu takes the CPU from the service; in the job of the hub, the route itself.

#### Scenario: the Mac turns dark while the app runs
- **GIVEN** the app running on a Mac in the light appearance
- **WHEN** the appearance is switched to dark
- **THEN** the next poll SHALL draw the strip for a dark menu bar

#### Scenario: the key is not set
- **GIVEN** no `AppleInterfaceStyle` in the global preferences
- **THEN** the strip SHALL be drawn for a light menu bar

#### Scenario: the process table with a current service
- **GIVEN** a service that answers `/api/mac/cpu`
- **WHEN** the menu reads the processes
- **THEN** its CPU SHALL be the service's and the app SHALL start no `ps`
