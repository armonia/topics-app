### Requirement: TURN-CEILING-07 — On a busy machine the line keeps moving, one turn at a time

A busy machine (the heat ladder at the step of the turns, more than 150% of load per core, or as many turns open as cores) SHALL NOT by itself stop the turns that start by themselves: they SHALL start one at a time, with twenty seconds between two starts, so that the next decision sees what the last one weighs. They SHALL stop only when the measured CPU of the whole machine is at 90% or more, when memory or temperature is at its limit, or when twice as many turns as cores are open; a ceiling the owner set by hand SHALL stay a limit. The load average alone SHALL never stop the line: it counts processes that live for a moment.

The CPU SHALL be the mean the heat ladder measured last. Nothing SHALL be measured for a turn that asks, and nothing SHALL be read from outside while the line is locked. A reading that is missing or older than a minute SHALL let turns through, never hold them.

Who goes next SHALL be the turn whose chat a person wrote in within the last hour, or whose parent chat they did, then the one that has waited longest. A turn that waited twenty minutes SHALL go before both and SHALL start whatever is full, but on a busy machine still one every twenty seconds. A chat that leaves the line because it is already working SHALL forget since when it waited. A message a person writes SHALL never wait.

#### Scenario: a busy night with CPU to spare
- **GIVEN** a load that stays at 1.9 per core, 30% of the CPU free and eight turns in line
- **WHEN** nothing else changes
- **THEN** one SHALL start every twenty seconds, and all of them within three minutes

#### Scenario: no CPU left
- **WHEN** the CPU is at 100% on a busy machine, or memory is at its limit
- **THEN** no turn SHALL start by itself until there is room, or until it has waited twenty minutes

#### Scenario: a whole line past twenty minutes
- **GIVEN** a full CPU and six turns that have all waited twenty minutes
- **WHEN** the line is looked at
- **THEN** one SHALL start, and the next only twenty seconds later

#### Scenario: nothing can be measured
- **WHEN** the heat ladder is off or its readings have stopped
- **THEN** the line SHALL move one turn at a time

#### Scenario: two wake at the same instant
- **WHEN** two turns ask together on a busy machine
- **THEN** one SHALL start and the other SHALL wait its pause

> Born on 30/12/2026: the load stood between 1.8 and 2.1 per core for a whole day, and of 1057 waits the median was 20.0 minutes, 742 of them ended only by the twenty-minute net, with a quarter of the CPU free.
> Tests: `server/services/turn-ceiling.test.ts`, `server/boot/turn-ceiling-wiring.test.ts`, `native/server-shared/src/server/turn_ceiling.rs`, `native/server-app/src/wire/turn_ceiling.rs`.
