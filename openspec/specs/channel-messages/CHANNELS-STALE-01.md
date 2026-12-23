
### Requirement: CHANNELS-STALE-01 — A silent agent is closed as stalled only after six hours, and the resume round is not a return

The channels service closes a live background agent as stalled only after six hours without a sign of life in its chat. A message within two minutes of that closure is the resume round itself and does not count as the agent coming back.

#### Scenario: three hours of silence is not a stall
- **GIVEN** a background agent that Topics reports alive and that has been silent in its chat for three hours
- **WHEN** the channels tick runs
- **THEN** the job stays running and no stalled closure is logged

#### Scenario: a message right after the closure is not a return
- **GIVEN** an agent closed as stalled
- **WHEN** a message appears in its chat less than two minutes after the closure
- **THEN** the job stays closed and no return is logged
