### Requirement: CHANNELS-CLI-02 — A command that cannot open its records says so

A one-shot command of the channels service that cannot open the records
database SHALL write the reason on stderr and exit with code 1. It SHALL NOT
abort, and `cron list` SHALL NOT pass it off as a list with no jobs.

#### Scenario: a walled agent asks for the scheduled jobs
- **GIVEN** an agent that is not allowed to read the records database
- **WHEN** it runs `cron list`
- **THEN** it reads why the list is missing and no crash report is written
