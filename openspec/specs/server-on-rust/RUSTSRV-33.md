### Requirement: RUSTSRV-33 - An option of the program never starts the server

The program SHALL start the server only when it is launched with no option;
`--started-by=<who>`, which names a test server in the process list, is a tag and
not an option. Asked
`--version` or `-V` it SHALL print its identity and exit 0; an option it does not
know SHALL be named and end it with exit code 2. In neither case SHALL it open the
database or write in the folders of the server: on a computer in use it would be a
second server on the data of the first.

#### Scenario: the version is asked on a computer in use
- **WHEN** the program is launched with `--version` where a server is at work
- **THEN** it prints its version and ends, starts nothing and touches no data
