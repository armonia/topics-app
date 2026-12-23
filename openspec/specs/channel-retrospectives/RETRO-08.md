### Requirement: RETRO-08 — The copy carries the whole of its jobs, or says from when

#### Scenario: The period of the jobs
<!-- @covers RETRO-08 -->
- **WHEN** a copy is asked
- **THEN** it SHALL be asked with only the text (CHAT-FORK-07), from 6 hours before the first line of its jobs to 1 hour after their last
- **AND** a Topics that ignores those fields SHALL give the copy it gave before

#### Scenario: The beginning does not fit
<!-- @covers RETRO-08 -->
- **GIVEN** a copy that says it starts later than asked, just made or found again after a cut request
- **WHEN** the question is written
- **THEN** it SHALL say the date the copy starts from, and to call partial a job begun before it
