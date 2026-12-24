### Requirement: CHANNELS-05 — A job that ran to its end is never told as lost

A background command missing from the Topics list SHALL NOT be declared lost
before Topics is asked how it ended. Every lost job, from the second attempt on
too, SHALL get a round that checks whether it already had its effect before any
loss is told. When it did, the chat SHALL read no loss notice, only the outcome.

#### Scenario: the command ended and left the list
- **GIVEN** a command that exited 0 and is no longer in the Topics list
- **WHEN** the tick confirms it is missing, at the first or the third attempt
- **THEN** no loss notice is written and its outcome follows the normal round

#### Scenario: a lost relaunch that had its effect
- **GIVEN** a relaunched job that is lost again
- **WHEN** the checking round answers that the work was done
- **THEN** no loss notice is written
