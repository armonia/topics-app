### Requirement: CMDRUN-07 — The time limit of a command takes its watchdog's sleep with it

A command launched with a time limit runs beside a watchdog subshell that waits on a `sleep`. When the leader sends TERM to the watchdog, the watchdog SHALL end its `sleep` too, whatever instant the TERM lands at, including between the fork of the `sleep` and the moment it executes. The TERM handler SHALL send the TERM first and repeat it until the `sleep` is gone, bounded in turns; on a host without `ps` it SHALL still send at least one TERM. A `sleep` left in the group would keep the leader's drain waiting until the limit and the exit code would never be written.

#### Scenario: TERM right after the fork of the sleep
- **GIVEN** a watchdog subshell that signals itself right after forking its `sleep`
- **WHEN** the handler runs
- **THEN** no `sleep` of that watchdog is left running

#### Scenario: a host without ps
- **GIVEN** a PATH with no `ps`
- **WHEN** the watchdog receives TERM while its `sleep` runs
- **THEN** the `sleep` is killed

The wait of a leader on the processes its command left behind SHALL start few processes of its own: after about half a minute it takes a round every 10 seconds instead of every second, and asks for the user id once. A Stop SHALL NOT be slept through: the exit code is written as soon as the peers leave, within the grace that precedes SIGKILL.

#### Scenario: a long wait
- **GIVEN** 30 commands that each left a process running
- **WHEN** their fast rounds are over
- **THEN** ten seconds of waiting start at most a few processes per command

#### Scenario: Stop during a long pause
- **GIVEN** a leader pausing between two rounds
- **WHEN** the stop file is written and TERM reaches the group
- **THEN** the pause ends, rounds are once a second again, and the exit code is written when the peers are gone
