### Requirement: TURN-CEILING-06 — A pause for heat takes only what loads this computer

The heat ladder SHALL NOT pause a job whose processes hold less than 20% of one core, at any level, even when it is the only candidate, and neither SHALL the owner's choice to pause. A launch to another machine (the `offload` command, or the one `offload-guard.json` names) and everything it starts SHALL count nothing towards that weight, so a launch already started SHALL end while the ladder is at its highest level. What runs beside a launch in the same tree SHALL still count. Both servers SHALL follow these rules.

#### Scenario: only waits and launches
- **GIVEN** a computer at the pause level whose stoppable commands are waits and launches to another machine
- **WHEN** the ladder takes its next step
- **THEN** nothing SHALL be paused

#### Scenario: one heavy job among them
- **GIVEN** the same commands and a local build
- **WHEN** the ladder takes its next step
- **THEN** only the build SHALL be paused

> Born on 28/12/2026: at level 3 and 4, thirty processes were stopped and fifteen chats waited, almost all of them `sleep`, `tail`, `scp` and two offload launches (0.03 and 0.13 s of CPU).
> Tests: `server/services/machine-heat.test.ts`, `native/server-metering/src/machine/heat/tests.rs`.
