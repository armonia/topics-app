# Harness rule and hook usefulness

### Requirement: HARNESSUSE-01 — Measured verdict per hook, cuts only after a decision
The usage probe reads the agent CLI session transcripts of the last N days and gives every declared or observed hook a count and a verdict: stopped (a block that changed what the agent did), noise (fired and changed nothing, failed to run, or the block was retried unchanged) or never fired. Each verdict carries example evidence. A Stop or context hook that only emits output is noise unless it explicitly blocks the stop or the agent then acts differently. Hashed prompt ids that no settings file declares are dropped. A Stop hook block is read from a hook_blocking_error attachment or a "Stop hook feedback" user line. Every instruction line gets its own verdict, count and two examples: stopped when a hook block quotes it, otherwise not measurable (never noise by default), and proposed for review by hand. The transcript reader covers Claude Code JSONL only; another harness needs its own reader. Cuts are proposals: applying them touches only what has a recorded cut decision.

#### Scenario: a real block and an empty one are told apart
- **GIVEN** transcripts with one block followed by a different call and one block followed by the identical call
- **WHEN** the report is built
- **THEN** the first hook is stopped and the second is noise

#### Scenario: no cut without a decision
- **GIVEN** a settings file with a hook that never fired and no recorded decision
- **WHEN** apply runs
- **THEN** nothing is removed
