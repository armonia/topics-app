### Requirement: PROC-CLOCK-01 - A forced stop reaches the process it was asked for, and no other

A process SHALL be known by its pid and by something no correction of the clock moves: on Linux the
boot and the kernel tick it started at, elsewhere the start time the system stored.

One rule commands the stop of a command: a signal, the first one too, SHALL go only to a process
recognised as the command's in ONE reading, or to the command's group. In one reading the pid, the
parent, the group and the start of a process come together; asked one after the other, a pid that
changed hands in between was taken for the command's. A reading that took more than a second to come
SHALL be asked again: it says who the processes were. The tries SHALL take five seconds at most, and a
question nobody waits for any more SHALL be killed, not only left alone: it would hold the host open.

Stopping a command SHALL send SIGTERM to its group and to everything it started outside it and, after
five seconds, SIGKILL to what is still the same process and to what those started meanwhile. The group
SHALL be forced only while one of those processes is in it. When no reading comes, the group SHALL
still get SIGTERM, nothing SHALL be forced, and the log SHALL say that what left the group was not
stopped. In doubt a process SHALL be left alive, with a line in the log.

What this cannot know: a child that leaves the group and loses its parent in the instant between a
reading and the first signal. Nothing then ties it to the command any more.

#### Scenario: the clock is corrected while a command is being stopped
- **GIVEN** a command on Linux that ignores SIGTERM
- **WHEN** the clock of the machine is corrected during the five seconds
- **THEN** the command SHALL be forced all the same

#### Scenario: the pid belongs to another process by now
- **GIVEN** a command that ended after SIGTERM, whose pid another process took
- **THEN** that process, and the group it leads, SHALL get no signal

#### Scenario: a pid changes hands while the system answers
- **GIVEN** a child of the command that ended while the list of the processes was being answered, and another program that took its pid
- **WHEN** the answer comes, late, with the child still in it
- **THEN** it SHALL be asked again, and the other program SHALL get no signal, not even the first

#### Scenario: a child born while the system answers
- **GIVEN** a command that starts a child in a group of its own while the list is being answered
- **THEN** the child SHALL be stopped with the command

#### Scenario: nobody answers
- **GIVEN** a `ps` that never ends
- **WHEN** a command is stopped
- **THEN** its group SHALL get SIGTERM within five seconds, what left the group SHALL stay alive and be said, and no `ps` SHALL be left running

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
