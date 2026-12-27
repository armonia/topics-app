### Requirement: KANBAN-ROUND-CAUSES-01 — Why cards go another round is read from their threads, one cause for each round

The first round is the work; a later round is a delivery followed by a return to work, where a delivery is a card that reached review or done, or a note that refused it. The two entries into `in_progress` of one send-back (from review, then through the queue) SHALL count as one round. A read-only probe on the board's database SHALL give each round after the first exactly one cause, read from the card's own thread: red static check, red test, red check the thread does not name (divided by the CI jobs its note names), missing requirement line (spec-flow D24), conflict with main, send-back by a reviewer or a person, red CI on main after the land, answer to the agent's question, restart or change of machine, wait for quota or resources, turn cut before delivery, or no signal.

It SHALL report the share of cards done in one round, and SHALL count a delivery as red on the fast gates only when the red is about the delivered commit. Rounds with no signal SHALL be listed with their status reasons, so that the unexplained share can be audited.

#### Scenario: a restart during a round that already had a red check
- **GIVEN** a card whose delivery was stopped by a red static check, and whose server then restarted
- **WHEN** the card enters `in_progress` again
- **THEN** that round SHALL be counted as a red static check, not as a restart

#### Scenario: a refusal that travels inside a red note
- **GIVEN** a delivery refused before review, with the server's red note, for a missing `Req:`/`Change:` line or for a conflict with main
- **WHEN** the round that follows is given its cause
- **THEN** it SHALL be counted as a missing requirement line or as a conflict with main, not as an unnamed red check

#### Scenario: a send-back that goes through the queue
- **GIVEN** a card sent back from review to `in_progress`, then moved to `todo` and started again
- **WHEN** its rounds are counted
- **THEN** the send-back SHALL count one round

#### Scenario: a red fixed inside the turn
- **GIVEN** a red check followed by a green one before the card left its round
- **WHEN** the next round is counted
- **THEN** the red SHALL NOT be its cause

> Tests: `scripts/card-round-causes.test.ts`.
