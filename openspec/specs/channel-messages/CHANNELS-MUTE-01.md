### Requirement: CHANNELS-MUTE-01 — A chat turn is reported as stuck for its silence, not for its length

The reliability measure SHALL report a chat turn of the last 24 hours as stuck
only when some stretch between the arrival of the message and the close of the
turn, longer than 30 minutes, had no message delivered to the person in that
conversation. A failed read of the turn's background launches, written under its
id by a later round, SHALL NOT move the close of a turn that left another mark
of it.

#### Scenario: a long turn that keeps writing
- **GIVEN** a turn open for more than 30 minutes that never stayed quiet that long
- **WHEN** the measure runs
- **THEN** the turn is not reported

#### Scenario: a silent turn
- **GIVEN** a turn with more than 30 minutes and no message delivered to its conversation
- **WHEN** the measure runs
- **THEN** the turn is reported
