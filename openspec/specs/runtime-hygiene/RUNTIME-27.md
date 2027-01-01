### Requirement: RUNTIME-27 — The desktop shell empties an oversized localStorage WAL at launch

On macOS, before any webview opens it, the shell SHALL run
`wal_checkpoint(TRUNCATE)` on a webview localStorage database whose `-wal` is
larger than the limit (default 200 MB; `walLimitMb` in `webview-storage.json`
of the app config folder, or `TOPICS_WEBVIEW_WAL_LIMIT_MB`; 0 = off). It SHALL
clone the files first, verify integrity and stored items after, and put the
files back when anything does not add up. It SHALL NOT touch a database another
connection holds open, and no failure SHALL stop the launch.

#### Scenario: a log over the limit
- **GIVEN** a database whose log is over the limit
- **WHEN** the app starts
- **THEN** the log SHALL be 0 bytes, every key and value unchanged, and the integrity check ok

#### Scenario: a damaged database
- **GIVEN** a database that fails to open or fails the integrity check
- **WHEN** the app starts
- **THEN** the launch SHALL go on and the original files SHALL remain

#### Scenario: a log within the limit, or another instance
- **GIVEN** a log within the limit, or a database another process has open
- **WHEN** the app starts
- **THEN** no file SHALL change
