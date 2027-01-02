### Requirement: MACHINE-87 - A card running on another machine says what its agent is doing

The run report SHALL carry `doing` (the tool in progress, the last lines, the start of the turn) while the run is at work, cut as the local peek cuts it (3 lines of 240 characters). A paired node reads it from the card's own chat; Claude's cloud reads it from the session events. The delegated report SHALL NOT carry it. A report without it (an older node) SHALL change nothing.

The primary SHALL keep the last `doing` in memory with the run's slot, refilled by the next poll after a restart, and `GET /api/all-boards/tasks/:id/peek` SHALL answer with it, ahead of a chat left on the card by an earlier turn. It SHALL stop when the run ends, the card leaves the machine, or the node has missed 3 polls.

MISURA: `bun test shared/task-session-peek.test.ts` green, and in CI the Rust tests that name this requirement (`native/server-app/src/wire/dispatcher/remote/e2e_tests.rs`, `native/server-nodes/src/serve_tests.rs`).

#### Scenario: a card at work on the cloud
- **GIVEN** a session with a tool call still without a result
- **WHEN** the person reads the card's peek
- **THEN** it SHALL name that tool, the agent's last lines and the start of the turn
