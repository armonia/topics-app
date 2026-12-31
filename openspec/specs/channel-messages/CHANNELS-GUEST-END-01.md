### Requirement: CHANNELS-GUEST-END-01 — The end of a guest turn stops only what the turn left running

At the end of a guest turn the channels service SHALL stop every process still running in the sandbox of that turn, also one detached on purpose, and no other process. Services of macOS and apps that run in a sandbox of their own, such as Beeper and Discord, SHALL stay running, also when their sandbox may read the folder where the turn's mark sits. The same holds when the tests of the service run.

#### Scenario: a guest leaves a detached process
- **GIVEN** a process the guest started with `nohup` or in a new session
- **WHEN** the turn ends
- **THEN** that process is stopped

#### Scenario: a program reads the whole folder of the mark
- **GIVEN** a program in its own sandbox that may read the folder of the turn's mark
- **WHEN** the turn ends
- **THEN** that program keeps running
