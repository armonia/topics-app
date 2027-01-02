### Requirement: HUBBR-24 — The reads polled all day do not start a process at every poll

The usage service (`services/hub`) SHALL answer `/api/mac/backup` from the backup state file, with no child process, and SHALL keep its copy of `/api/overview` for at least 60 seconds.

#### Scenario: The backup line
- **GIVEN** a backup state file whose last run failed
- **WHEN** `/api/mac/backup` is read
- **THEN** the answer SHALL carry that run with the recorded error and the runs before it, computed by the service itself

#### Scenario: Two polls, one reading
- **GIVEN** a window that polls every 30 seconds
- **WHEN** `/api/overview` is asked twice in a row
- **THEN** the second answer SHALL come from the kept copy
