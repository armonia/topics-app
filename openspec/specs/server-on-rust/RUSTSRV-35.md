### Requirement: RUSTSRV-35 - The server asks for the open files it needs

Before it opens anything the server SHALL raise its soft limit of open files to
65,536, or to the hard limit when that is lower, and SHALL say in its log what it
ended up with. It SHALL NOT lower a limit already higher, and it SHALL start all
the same when the system refuses.

The system starts a program with few: 256 on a Mac for one opened from the Finder,
1,024 on most Linux. Bun raised the limit by itself as it started, and the server
on it never had to.

#### Scenario: the installed app starts the server
- **WHEN** the server is started with a soft limit of 256
- **THEN** its log SHALL say `open files allowed: 65536`, or the hard limit when that is lower

#### Scenario: a limit already higher
- **WHEN** the soft limit is above 65,536
- **THEN** it SHALL stay as it is
