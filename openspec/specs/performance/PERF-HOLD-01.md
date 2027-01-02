### Requirement: PERF-HOLD-01 - A command waits for the computer no longer than it has worked

The two brakes of the processor, the budget of Topics and the heat of the computer, stop the commands of
the agents and let them go on later. A hold SHALL be no longer than the work the command has done, its time
running without the time it was held; a minute is always allowed, and the longest hold of each brake stays
(four minutes, ten minutes). Until it has worked for a minute a command SHALL be held for no more than a minute in all.

What counts is the work done, never the age: a command that began long ago and was held most of the time has
worked little, and one that has just begun and loads the computer SHALL be held again as soon as it has
worked for as long as it was held. What one brake has asked the other SHALL count. A hold shorter than the
longest SHALL NOT use up the two a command may be asked, nor exempt it from the next, until all of them
together are as long as the longest: then it SHALL be left alone, as one held for that long at once.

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

#### Scenario: a command that has worked for an hour
- **THEN** it SHALL be held for four minutes at once, and then left alone
