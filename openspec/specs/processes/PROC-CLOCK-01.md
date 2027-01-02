### Requirement: PROC-CLOCK-01 - A forced stop reaches the process it was asked for, and no other

A process SHALL be known by its pid and by something no correction of the clock moves: on Linux the
boot and the kernel tick it started at, elsewhere the start time the system stored.

One rule commands the stop of a command: a signal, the first one too, SHALL go only to a process
recognised as the command's in ONE reading, to the command's group, or to the very process whoever asks
has named. The commands of an agent and the processes the server stops SHALL go by this one rule. In one reading the pid, the
parent, the group and the start of a process come together; asked one after the other, a pid that
changed hands in between was taken for the command's. A reading that took more than a second to come
SHALL be asked again: it says who the processes were. The tries SHALL take five seconds at most, and a
question nobody waits for any more SHALL be killed, not only left alone: it would hold the host open.

Stopping a command SHALL send SIGTERM to its group and to everything it started outside it and, after
five seconds (or the time the server gives), SIGKILL to what is still the same process and to what those
started meanwhile. The group SHALL be forced only while one of those processes is in it, or while its
number was never free since the stop was asked: the system gives no process a number that a process or a
group still has, so whoever is in such a group is the command's, a child started on the way out included.
That SHALL be looked at without a break, by signal 0 and not by a reading; after two seconds without a
look nobody can say it any more. The same SHALL hold for the pid of a process that leads no group. In doubt
a process SHALL be left alive, with a line in the log.

A good reading may never come: on a loaded Mac `ps` may stop answering, or answer every time later
than a second. After five seconds of tries the stop SHALL leave all the same: SIGTERM SHALL go to the
command and to its group, and the log SHALL say that what it started elsewhere was not asked to stop.
The reading SHALL be asked again at growing distances, from two seconds to thirty, for four minutes, before
either half, while something of the command is still there: nobody else asks again for a command of an
agent. Whoever is found late SHALL get SIGTERM and a grace of its own. If no good reading ever comes, nothing
SHALL be forced, and the log SHALL name what was left, each with its pid and its command.

What this cannot know: a child that leaves the group and loses its parent in the instant between a
reading and the first signal. Nothing then ties it to the command any more. And a turn host that ends
meanwhile takes the tries with it: one told to close, or one that serves a single turn.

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

#### Scenario: the answer comes at the fourth time
- **GIVEN** a command that ignores SIGTERM, and a `ps` that fails three times
- **THEN** the command SHALL be forced when the fourth answers, with what it started in a group of its own

#### Scenario: a child started on the way out
- **GIVEN** a command that starts a child in its own group at SIGTERM, and ends
- **THEN** the child SHALL be forced, though no earlier reading knew anybody who is left

#### Scenario: nobody answers
- **GIVEN** a `ps` that never ends
- **WHEN** a command is stopped
- **THEN** its group SHALL get SIGTERM within five seconds, what left the group SHALL stay alive and be said, and no `ps` SHALL be left running

### Requirement: PROC-CLOCK-02 - What an earlier server wrote of a process is still read

The identity of a command left running and of a command paused SHALL survive a restart of the server
and a correction of the clock. An identity an earlier server wrote as a date SHALL be compared with a
date, never taken for another process because its words are different; a command that does not match
by its date SHALL be known by what the registry of the process groups holds of its leader.

Nor SHALL a change of time zone or of season hide it. What is written now SHALL be what the kernel holds,
which no zone moves. A date of an earlier server says no zone: in another one it SHALL be believed when the
two dates are apart by what zones are apart (quarters of an hour, from UTC-12 to UTC+14) and the process
started within a minute of its row, whose time is UTC. Any other difference is another process.

For a command that was paused, or slowed for the heat, the doubt goes the other way: one left stopped is
lost, while continuing one that runs does nothing. So only two identities that can be compared and differ
SHALL leave it stopped. A date that says no zone, and a line with no start, SHALL NOT: the process SHALL be
continued. This SHALL hold for the server at its start, for the thaw of a command while the server runs, and
for the guard, a shell that outlives them both. Nor SHALL silence leave it stopped: a pid missing from the
answer of `ps` SHALL be continued like the others, and a guard that gets no answer, or whose `ps` never
returns, SHALL continue within half a minute whoever it has written down.

Known limits of the guard, each of which takes two or three rare things at once. Its last resort continues the
whole record, a pid it had already told to be another's included. And a `ps` that never returns while the owner
is alive holds the guard there: it sees neither the end of the owner nor its own ten minutes.

#### Scenario: the first start after the update
- **GIVEN** a command still running whose row holds the date `ps` told an earlier server
- **WHEN** the server starts
- **THEN** it SHALL be adopted, and its row SHALL hold the new identity from then on

#### Scenario: the computer changed time zone, or its season
- **GIVEN** a command still running, dated in Rome by an earlier server
- **WHEN** the server starts in New York, or where the clock is an hour ahead
- **THEN** it SHALL be adopted, and its row SHALL hold the new identity from then on
- **AND** a process with the same pid that did not start with the row, or not at that second, SHALL NOT be

#### Scenario: a paused command of an earlier server
- **GIVEN** a paused command on Linux recorded with a date, and a server that reads the kernel's marks
- **THEN** it SHALL be continued

#### Scenario: a command paused in Rome, and a flight
- **GIVEN** a command stopped and written down in Rome, by this server or by an earlier one
- **WHEN** the server, or the guard, looks at it in New York
- **THEN** it SHALL be continued
- **AND** another process that holds its pid by then SHALL get no signal
