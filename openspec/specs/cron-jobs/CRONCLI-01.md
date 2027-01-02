### Requirement: CRONCLI-01 — The command line says what a job really is, and ok only for what it did

`cron edit` SHALL write every option it accepts and SHALL refuse the others, with an error that names the option and a non-zero exit, leaving the job as it was. A command given to `edit` SHALL pass the same check as in `cron add`: `--command` is not empty, `--command-argv` is a JSON list of strings with the program first. An option that does not fit the kind of job (a command on an agent's job, a prompt on a command's job) SHALL be refused. For a job whose time is kept by Topics the whole edit SHALL be checked before the first write, so that a refusal changes neither side.

`cron show` SHALL say whether the job really runs. When Topics keeps its time, `paused`, the schedule and the next start SHALL be those of Topics, with `startedBy` naming it; the body (prompt, command, delivery) SHALL stay the one of the file, which keeps the definition paused only so that it does not start twice.

#### Scenario: a job started by Topics is shown
- **GIVEN** a job with `paused: true` in `jobs.json` and its schedule on in Topics
- **WHEN** a caller runs `cron show <id>`
- **THEN** it SHALL say `paused: false`, the next start and that Topics starts it
- **AND** with the schedule off in Topics it SHALL say `paused: true`

#### Scenario: the command of a job is changed
- **GIVEN** a command job in `jobs.json`
- **WHEN** a caller runs `cron edit <id> --command '<new text>'`
- **THEN** `run.argv` SHALL be the new command, and the exit SHALL be 0

#### Scenario: an option the edit cannot write
- **WHEN** a caller gives `cron edit` an option it does not know, or one for the other kind of job
- **THEN** the exit SHALL NOT be 0, the error SHALL name the option, and the job SHALL be unchanged in the file and in Topics
