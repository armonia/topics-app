### Requirement: PERF-HOLD-01 - A command waits for the computer no longer than it has been let run

The two brakes of the processor, the budget of Topics and the heat of the computer, stop the commands of
the agents and let them go on later. A hold SHALL be no longer than the command has been let run: the time
since it began less the time it was held. A minute is always allowed, and the longest hold of each brake stays
(four minutes, ten minutes). Until it has run for a minute a command SHALL be held for no more than a minute in all.

The time it was held never counts: a command that began long ago and was held most of the time has run
little, and one that has just begun and loads the computer SHALL be held again as soon as it has
run for as long as it was held. What one brake has asked the other SHALL count. A hold shorter than the
longest SHALL NOT use up the two a command may be asked, nor exempt it from the next, until all of them
together are as long as the longest: then it SHALL be left alone, as one held for that long at once.

With more than one to choose from, the budget SHALL stop first, among the commands, who may be held for
longest, and of those the youngest: it stops one every half a minute, and a row of short ones would take all its
turns while the long ones load the computer. The checks of the cards still come before the commands.

Known limit: the time spent waiting, in a queue or for the network, counts as run. A command that queued for ten
minutes may be held for four as it begins to work. The time of the processor would tell them apart.

A command that has waited enough SHALL go on then, not at the next beat: beats are late on a loaded computer.
Its output SHALL say for how long it was held and why, for a command in the background of Claude Code too. The freezer of
the memory SHALL NOT go by this rule: a command that has just begun may be the one that fills the memory.

#### Scenario: a command of a few seconds on a loaded computer
- **GIVEN** a command that needs 24 seconds of work, and a computer over its budget all the time
- **THEN** it SHALL end, and SHALL NOT have been held for more than a minute

#### Scenario: a heavy command that has just begun
- **GIVEN** a command that loads the computer and has just begun
- **WHEN** ten minutes pass over the budget
- **THEN** it SHALL have been held for at least four of them

#### Scenario: many commands, short and long together
- **GIVEN** ten commands that have run for an hour and one that begins every ten seconds, over the budget
- **WHEN** four minutes pass
- **THEN** at least seven SHALL have been held at the same time, none of them one that has just begun

#### Scenario: a command that has worked for an hour
- **THEN** it SHALL be held for four minutes at once, and then left alone
