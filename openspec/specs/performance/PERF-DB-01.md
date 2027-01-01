### Requirement: PERF-DB-01 — The server reads its database from the file map, whole

A reader of the server SHALL map the whole database file, also past 2 GB, so
that no page of it costs a system call to read.

#### Scenario: a database of several gigabytes
- **GIVEN** the server built with its database library
- **WHEN** a reader opens the database
- **THEN** the size it may map is at least 8 GB
