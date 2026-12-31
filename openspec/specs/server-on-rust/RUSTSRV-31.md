### Requirement: RUSTSRV-31 - The server outlives whoever reads its log

A server whose standard output or error is a pipe or a socket SHALL keep answering
after the reader of that pipe is gone: the installed app reads the log of the server
it starts, and an app that crashes must not leave behind a server that is up and
answers nobody. Lines written while the reader is there SHALL reach it, the last ones
before an exit included; lines written after SHALL be dropped. A log that goes to a
file or a terminal SHALL be left alone.

On Windows the server still logs straight into the pipe it was given.

#### Scenario: the reader leaves
- **GIVEN** a server started with its output in a pipe, that answers
- **WHEN** the reader closes the pipe
- **THEN** the next requests SHALL get the same answer as before
