### Requirement: CHANNELS-JOINED-01 — An answer to a joined message reaches the chat

A send that names the turn of a message joined into another turn, whether it was
merged while queued or taken into the turn in flight, SHALL go to the chat of
the turn that took it, under that turn's number and by that turn's rules.

#### Scenario: the agent names the number of the latest message
- **GIVEN** two messages of one chat, the second joined to the turn of the first
- **WHEN** the agent sends an answer naming the turn of the second
- **THEN** the answer is queued for that chat as a send of the first turn
