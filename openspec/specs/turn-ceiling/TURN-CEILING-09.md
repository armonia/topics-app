### Requirement: TURN-CEILING-09 - The line reads each chat once per look

Counting the places SHALL NOT read the database once per waiter: whether an open chat waits for a person SHALL be read at most once per second for each chat, however many turns ask.

#### Scenario: twenty turns ask at the same look
- **WHEN** two chats are working and twenty turns ask for a place within the same second
- **THEN** the server SHALL read the last message of each of the two chats once
