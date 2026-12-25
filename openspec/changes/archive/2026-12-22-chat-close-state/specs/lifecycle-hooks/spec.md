## MODIFIED Requirements

### Requirement: HOOKS-04 — A turn-end hook can ask the agent to carry on

A `turn-end` hook that exits zero and prints on stdout exactly one JSON object
with `"decision": "block"` and a non-empty string `"reason"` SHALL make the
system send `reason` to the same chat as the next turn, so the agent continues
with its whole context and tools (the contract of Claude Code's Stop hook).
Anything else on stdout SHALL keep the behaviour of HOOKS-02; a non-zero exit
SHALL keep writing its stderr in the chat; any other event SHALL ignore the
request. When several `turn-end` hooks are declared, the first that asks SHALL
win and the ones after it SHALL NOT run.

The continuation SHALL go through the chat route, the same door the goal loop
uses, never through a second path to the provider. Its row SHALL be a `user`
row marked with a `hook-nudge` block carrying the consecutive attempt, so the
transcript draws one compact service line and never shows the person saying
it; the row SHALL count as the machine's everywhere a `goal-nudge` does
(prompt numbering, sidebar preview, person usage, board column).

The block SHALL also name the hook that asked (the file its command runs) and
carry `endOfWork` when that entry declares `"endOfWork": true`: the turn it asks
for closes the work, and it is the only one the automatic archive takes for it
(TOPIC-DONE-01). The field SHALL default to false, SHALL be ignored with a
warning on any other event, and no hook SHALL be recognised by its name or text.

The payload of `turn-end` SHALL carry `stop_hook_active`, true when a chain of
hook continuations is already running in the session. The system SHALL honour
at most 3 hook continuations since the last row the person typed, counted on
the stored rows (machine rows and resumes in between neither count nor reset
it, and the count survives a restart), and SHALL ignore and log the request
past that. It SHALL NOT continue, and SHALL log why:
- a turn that did not end on its own (stopped, failed, discarded) or that left
  a question waiting on the person;
- a turn that is no longer the chat's last row when the hook answers (machine
  notices written after it, such as a goal's stop line, do not count);
- a native sub-agent's chat (its parent drives it);
- a turn end for which the goal loop really bought a turn (continuation or
  tool-budget resume): one turn per turn end, the goal loop decides first and
  the hook's request waits for its outcome. A goal met, capped or stalled
  leaves that end to the hook.
A refusal of the route (a 409: another turn holds the session) SHALL mean not
sent, logged. No failure of the continuation SHALL touch the turn that ended.
A `hook-nudge` mark SHALL travel to a resent copy of its row (Retry, resume)
only while nobody answered that row, never onto a message the person typed
with the same words after an answer.

#### Scenario: Only the declared hook closes the work
- **GIVEN** two `turn-end` hooks, one with `"endOfWork": true`
- **WHEN** each asks for one more turn in its own chat
- **THEN** both rows SHALL name their hook and only the declared one's SHALL carry `endOfWork`

#### Scenario: A hook asks to continue and the chat gets one marked turn
- **GIVEN** a `turn-end` hook that exits 0 printing `{"decision":"block","reason":"run the retrospective"}`
- **WHEN** a native turn ends on its own
- **THEN** exactly one `user` row with content `run the retrospective` and the block `hook-nudge` (attempt 1) SHALL be written through the chat route
- **AND** the next turn's hook payload SHALL carry `stop_hook_active: true`

#### Scenario: A hook that always asks stops at the ceiling
- **GIVEN** a `turn-end` hook that asks to continue at every turn
- **WHEN** three hook continuations have run in a row
- **THEN** the fourth request SHALL be ignored and logged, and no fourth row SHALL be written
