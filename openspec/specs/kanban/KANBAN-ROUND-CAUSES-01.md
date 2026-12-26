### Requirement: KANBAN-ROUND-CAUSES-01 — Why cards go another round is read from their threads, one cause for each round

A round is one entry of a card into `in_progress`. A read-only probe on the board's database SHALL give each round after the first exactly one cause, read from the card's own thread: red static check, red test, red check the thread does not name, conflict with main, send-back by a reviewer or a person, red CI on main after the land, answer to the agent's question, restart or change of machine, wait for quota or resources, turn cut before delivery, or no signal.

It SHALL report the share of cards done in one round, and SHALL count a delivery as red on the fast gates only when the red is about the delivered commit. Rounds with no signal SHALL be listed with their status reasons, so that the unexplained share can be audited.

#### Scenario: a restart during a round that already had a red check
- **GIVEN** a card whose delivery was stopped by a red static check, and whose server then restarted
- **WHEN** the card enters `in_progress` again
- **THEN** that round SHALL be counted as a red static check, not as a restart

#### Scenario: a red fixed inside the turn
- **GIVEN** a red check followed by a green one before the card left its round
- **WHEN** the next round is counted
- **THEN** the red SHALL NOT be its cause

> Tests: `scripts/card-round-causes.test.ts`.
