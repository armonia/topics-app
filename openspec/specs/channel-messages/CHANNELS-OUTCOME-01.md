### Requirement: CHANNELS-OUTCOME-01 — A finished agent's outcome reaches the person even when a restart cut the parent's answer

When the parent's answer to a sub-agent's result is cut by a Topics restart
(`cut-by-restart`) without a resume notice from Topics, the channel service
SHALL wait for Topics to resume that answer only for a short grace (the boot
resume plus one periodic resume sweep). Past the grace with no resumed turn,
the parent SHALL get a round with the agent's outcome, so the person who asked
receives it without having to write. A cut that carries Topics' own resume
notice (a rate limit, a clean restart) keeps being waited for as before.

#### Scenario: the release switch cuts the answer that carried the outcome
- **GIVEN** a finished agent whose result woke the parent, and the parent's answer cut by a restart with no resume notice
- **WHEN** the grace has not passed yet
- **THEN** nothing is sent and the job stays open, waiting for Topics
- **WHEN** the grace passes and Topics has not resumed the answer
- **THEN** the parent gets one round with the agent's outcome and the job closes
