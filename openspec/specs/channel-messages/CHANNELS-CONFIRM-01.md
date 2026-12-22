### Requirement: CHANNELS-CONFIRM-01 — A relayed confirmation is shown once and answered from its thread

A confirmation relayed to a chat stays with its turn until the turn ends. The same question of the same turn is not sent again, also after a restart of Topics. A «sì» written in the thread opened for the answer reaches the call waiting now.

#### Scenario: Topics restarts while the question is waiting
- **GIVEN** a confirmation already shown in the chat
- **WHEN** the call reads as running and then as waiting again, or a new call asks the identical question
- **THEN** no second message is sent

#### Scenario: the answer is written in the thread
- **GIVEN** a confirmation whose message opened a thread
- **WHEN** the owner writes «sì» in that thread
- **THEN** the waiting call gets the confirmation and no new turn is queued
