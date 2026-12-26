### Requirement: DESK-ESTIMATE-01 — The work measure never takes an automatic guard for the owner

`tools/estimates/stime.py` SHALL count, for each measured job, the messages the owner wrote (`messaggi`) apart from the turns an automatic turn-end guard asked for (`guardie`). A guard SHALL be recognised by the `hook-nudge` mark of its row in the Topics database, and by the `Stop hook feedback:` opening in a Claude Code transcript.

Nobody SHALL be recorded as waiting for the owner because of a guard. In the Topics database the gap before a guard SHALL count as idle time, neither waiting nor work. A row marked as written by the machine or by an agent SHALL NOT count as a message of the owner; a marked row the owner sent again by hand (`byPerson`) SHALL count, and SHALL be waited for.

#### Scenario: the only message after the envelope is a guard
- **GIVEN** a card job whose only user row after its envelope is a guard, 10.6 minutes after the agent stopped
- **WHEN** it is measured
- **THEN** it SHALL have zero messages of the owner, one guard, zero minutes of waiting and 10.6 idle minutes

#### Scenario: the owner sends the same nudge by hand
- **GIVEN** the same row marked `byPerson`
- **WHEN** it is measured
- **THEN** it SHALL count as one message of the owner, with 10.6 minutes of waiting

#### Scenario: hook feedback in a transcript
- **GIVEN** a transcript where a `Stop hook feedback:` row follows the agent's answer
- **WHEN** it is measured
- **THEN** it SHALL count as a guard and SHALL add no waiting

Every mark the server puts on a machine row (`MACHINE_ROW_KINDS`) SHALL be one the measure knows.

> Tests: `tests/unit/ported-desk-tools.test.ts` (rows written by the server's own functions, and it runs `tools/estimates/tests/test_guards.py`).
