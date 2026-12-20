### Requirement: SUBAGENT-40 — A native child's turn is counted once, under the folder it worked in
The per-project totals SHALL count a native child's reported turn once, from its `usage_records` row, under the child's cwd (not under the project of the chat that spawned it). A message of that child already covered by such a row SHALL NOT count again; a turn still running, and every turn from before the ledger, stay on `messages`.

#### Scenario: Child working in another folder
- **WHEN** a child of a chat in project A works in folder B and its turn is reported
- **THEN** the turn moves from A to B and the grand total does not change; a message newer than the last ledger row still counts from `messages`
