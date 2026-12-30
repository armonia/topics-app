### Requirement: PROJECT-20 - A project registered in an agent's home has its row

The home of an always-on agent, and the folders in it, SHALL draw no project row: their chats are reached from the agents' row. A project registered INSIDE a home, not archived, SHALL be a project like the others: its row in the column, in its folder when it is in one, its chats under it and out of the agent's list. The home itself, registered or not, SHALL stay the agent's.

#### Scenario: Registered inside a home
- **GIVEN** a project registered in a folder of an agent's home, with a chat
- **WHEN** the column is drawn
- **THEN** the project SHALL have its row with that chat under it
- **AND** the agent's list SHALL not hold that chat

#### Scenario: The home itself
- **WHEN** the registered folder is the agent's home, or the folder in it is not registered
- **THEN** no project row SHALL be drawn and its chats SHALL stay the agent's
