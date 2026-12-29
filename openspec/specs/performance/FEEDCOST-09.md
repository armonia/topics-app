### Requirement: FEEDCOST-09 — A reader that looks for a message is never given a cut page

The channel bridge SHALL ask a chat's messages with `fit=1` only where it needs
the newest row alone. Where it looks for a given message (the one it sent, the
turn a restart cut, the question before an answer, the wake of a job, an agent's
last answer) or carries the talk into a new chat it SHALL ask by count alone, so a heavy
answer never pushes that message out of the page and the reply out of the chat.

#### Scenario: a reply heavier than one page is ready
- **GIVEN** a message Topics already took, whose answer weighs 300 KB
- **WHEN** the bridge waits for it
- **THEN** the answer SHALL be delivered

#### Scenario: a cut turn is resumed past one page
- **GIVEN** a turn cut by a restart at 200 KB and resumed by Topics with 60 KB
- **WHEN** the bridge looks for what followed the cut
- **THEN** the resumed answer SHALL be delivered, not the cut
