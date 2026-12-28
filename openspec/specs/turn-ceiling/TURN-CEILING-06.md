### Requirement: TURN-CEILING-06 — A brake stops only what loads this computer

The heat ladder and the CPU budget governor SHALL follow one rule: neither SHALL stop a job whose processes hold less than 20% of one core, at any level, even when it is the only candidate, and neither SHALL the owner's choice to pause. A job already stopped SHALL stay known to the brake that holds it, whatever it weighs, until it is continued. A launch to another machine (the `offload` command, or the one `offload-guard.json` names) and everything it starts SHALL count nothing towards that weight, so a launch already started SHALL end while a brake is at its highest. What runs beside a launch in the same tree SHALL still count. The line a stopped command reads when it is continued SHALL name the brake that stopped it: CPU, heat or memory. Both servers SHALL follow these rules.

#### Scenario: only waits and launches
- **GIVEN** a computer at the pause level whose stoppable commands are waits and launches to another machine
- **WHEN** the ladder takes its next step
- **THEN** nothing SHALL be paused

#### Scenario: one heavy job among them
- **GIVEN** the same commands and a local build
- **WHEN** the ladder takes its next step
- **THEN** only the build SHALL be paused

#### Scenario: over the CPU budget
- **GIVEN** a budget exceeded, a build and a wait started after it
- **WHEN** the governor takes its next step
- **THEN** only the build SHALL be stopped, and with light commands only nothing SHALL be

> Born on 28/12/2026: at level 3 and 4, thirty processes were stopped and fifteen chats waited, almost all of them `sleep`, `tail`, `scp` and two offload launches (0.03 and 0.13 s of CPU).
> The same day the CPU budget had stopped or resumed 192 times against 5 pauses for heat.
> Tests: `server/services/machine-heat.test.ts`, `server/services/budget-governor.test.ts`, `native/server-metering/src/machine/heat/tests.rs`.
