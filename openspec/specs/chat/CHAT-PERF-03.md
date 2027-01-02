### Requirement: CHAT-PERF-03 — A call being written redraws its turn a few times a second

The server announces a call again at every piece of its arguments, with all the
arguments so far. The chat SHALL draw the first announcement at once and then at
most one every 300 ms, the newest, and SHALL draw the complete call as soon as
it arrives. A held announcement SHALL NOT change a call whose arguments are
complete. What the rows read of their turn (agent, model, duration, outcome)
SHALL stay the same object until one of those facts changes.

On 200 s of real frames those announcements were 45% of all the components React
ran, and WebKit collects that garbage late.

#### Scenario: a long edit is written
- **GIVEN** a chat open on a turn
- **WHEN** ninety announcements of one call arrive in a burst, then the complete call
- **THEN** the chat SHALL redraw a handful of times
- **AND** the row SHALL end on the complete arguments
