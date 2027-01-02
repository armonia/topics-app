### Requirement: MACHINE-80 - User services in a crash loop and the backup check

On macOS, when the user has LaunchAgents of their own, the verdict SHALL carry a `services` check, read-only: `warn` when a loaded agent kept alive by launchd last exited with a non-zero status other than SIGTERM, or when a loaded agent names an executable that does not exist; it SHALL be absent elsewhere. An agent whose current run has been up for 10 minutes or more SHALL NOT count as failing, whatever its last exit status; when the age cannot be read, the last exit status decides. With the `machineHealth` setting's `backupCheckCommand` set (default empty = no check, nothing runs), the verdict SHALL carry a `backup` check: the command runs in a shell with a 60 s deadline, and a non-zero exit or no answer in time SHALL be `warn`; with `backupMaxAgeHours` above 0 the last output line is the time of the last backup, and older than that SHALL be `warn`.

MISURA: `cargo test --manifest-path native/server-fleet/Cargo.toml --test machine_rounds` green.

#### Scenario: an agent that keeps failing
- **GIVEN** a loaded agent with `KeepAlive` whose last exit status is 78
- **THEN** the `services` check SHALL be `warn` and name its label

#### Scenario: an agent killed once and running since
- **GIVEN** a loaded agent with `KeepAlive` whose last exit status is -9 and whose current process has been up for 10 minutes or more
- **THEN** the `services` check SHALL NOT name it
