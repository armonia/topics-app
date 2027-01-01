### Requirement: RUSTSRV-14 - The Rust server does not hold copies of the database in its memory

A reading connection SHALL read the database file through a mapping the system
shares and can take back, and SHALL keep a page cache of its own only of a few
megabytes: with several pools of several readers, caches that hold the file add up
to hundreds of megabytes that nothing gives back.

On macOS and Linux the server SHALL write in its log, after ten minutes and then
every hour, what its memory is made of: what SQLite holds, what the program holds
and what the allocator keeps resident.

#### Scenario: a large table is read
- **WHEN** a reader goes through a table far larger than its cache
- **THEN** the pages of the file SHALL NOT stay in the memory of the server

#### Scenario: who holds the memory is asked
- **WHEN** the report is written
- **THEN** it SHALL name the memory of SQLite, of the program and of the process
