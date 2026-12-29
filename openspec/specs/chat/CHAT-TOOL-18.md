### Requirement: CHAT-TOOL-18 - What a call says while it works is on its card, not only at its end

A card SHALL show what is already known of a call still working, with no wait for
its answer:

- `wait_for_process`, and `TaskOutput` on a shell: the live log of the process
  (`shell-live-output`), in place of the answer until it comes;
- a partial output (`stream:tool_update`) of a call that is not a shell, such as
  the checks of a card: its text (`tool-call-partial`), until the answer;
- a sub-agent: its newest step in sight, until the reader scrolls up in the list;
- a process that runs and has printed nothing: since when, and in which file it
  writes when the output goes there.

#### Scenario: waiting for a build

- **GIVEN** a `wait_for_process` row open on a process still running
- **WHEN** the process prints
- **THEN** its lines are in the card before the tool answers

#### Scenario: a card's checks

- **GIVEN** an `update_task` call still running
- **WHEN** a `stream:tool_update` says «Check pre-review 2/5»
- **THEN** the open card shows it, and the answer takes its place
