### Requirement: CHANNELS-CLI-01 — A command line call with no text starts no turn

`agent` and `gateway call agent` SHALL refuse a missing, empty or
whitespace-only message with exit code 2 and one line on stderr, before any
turn starts. `--help` and `-h` SHALL print the usage and exit 0 without
starting a turn.

#### Scenario: a script calls the agent with nothing to say
- **GIVEN** a call with no message, a blank one, or a request for help
- **WHEN** the command runs
- **THEN** no turn reaches any chat
