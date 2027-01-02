### Requirement: PROC-CLOCK-01 - A forced stop reaches the process it was asked for, and no other

A process SHALL be known by its pid and by something no correction of the clock moves: on Linux the
boot and the kernel tick it started at, elsewhere the start time the system stored. Stopping a
command SHALL send SIGTERM to everything it started and, after five seconds, SIGKILL to what is
still the same process. Its process group SHALL be forced only while one of those processes is in
it. In doubt a process SHALL be left alive, with a line in the log.

#### Scenario: the clock is corrected while a command is being stopped
- **GIVEN** a command on Linux that ignores SIGTERM
- **WHEN** the clock of the machine is corrected during the five seconds
- **THEN** the command SHALL be forced all the same

#### Scenario: the pid belongs to another process by now
- **GIVEN** a command that ended after SIGTERM, whose pid another process took
- **THEN** that process, and the group it leads, SHALL get no signal

### Requirement: PROC-CLOCK-02 - What an earlier server wrote of a process is still read

The identity of a command left running and of a command paused SHALL survive a restart of the server
and a correction of the clock. An identity an earlier server wrote as a date SHALL be compared with a
date, never taken for another process because its words are different; a command that does not match
by its date SHALL be known by what the registry of the process groups holds of its leader.

#### Scenario: the first start after the update
- **GIVEN** a command still running whose row holds the date `ps` told an earlier server
- **WHEN** the server starts
- **THEN** it SHALL be adopted, and its row SHALL hold the new identity from then on

#### Scenario: a paused command of an earlier server
- **GIVEN** a paused command on Linux recorded with a date, and a server that reads the kernel's marks
- **THEN** it SHALL be continued
