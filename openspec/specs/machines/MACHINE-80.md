### Requirement: MACHINE-80 - User services in a crash loop and the backup check

On macOS, when the user has LaunchAgents of their own, the verdict SHALL carry a `services` check, read-only: `warn` when a loaded agent kept alive by launchd last exited with a non-zero status other than SIGTERM, or when a loaded agent names an executable that does not exist; it SHALL be absent elsewhere. With the `machineHealth` setting's `backupCheckCommand` set (default empty = no check, nothing runs), the verdict SHALL carry a `backup` check: the command runs in a shell with a 60 s deadline, and a non-zero exit or no answer in time SHALL be `warn`; with `backupMaxAgeHours` above 0 the last output line is the time of the last backup, and older than that SHALL be `warn`.

MISURA: `bun test server/lib/machine-health-probes.test.ts` green.

#### Scenario: an agent that keeps failing
- **GIVEN** a loaded agent with `KeepAlive` whose last exit status is 78
- **THEN** the `services` check SHALL be `warn` and name its label
