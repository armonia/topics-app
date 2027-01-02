### Requirement: SWAPSTOP-01 - The freezer of the memory gives a command a moment to stop

After its SIGSTOP the freezer reads whether the command has stopped, and gives up on it until the swap is over
when it has not. A busy process takes a few milliseconds to stop. So the state SHALL be read again, for up to
half a second, until somebody reads stopped; only then SHALL the freezer say that it had no effect, continue
everything it signalled, and leave that command alone.

#### Scenario: a busy command
- **GIVEN** a command that loads a core, stopped under sustained swap
- **WHEN** the first reading still shows it running and a later one shows it stopped
- **THEN** it SHALL count as frozen
