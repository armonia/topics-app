### Requirement: TOPIC-ARCHIVE-01 - Every road that archives a chat does the same things

Archiving a chat from the chat itself, archiving a whole project, and discarding a card's attempt SHALL have the same effects, on the Bun and on the Rust server: the flag and its frame, unread at zero, the chat gone from the shared window state with its browser window, its tracked session dormant, an open question released, its attention idle, its retirement recorded, its evidence folder gone, the processes of the topic and of its commands stopped, and its turn checkpoints dropped. A step a road leaves out on purpose SHALL be written in the test of the roads, with its reason. The retirement reason names the road.

#### Scenario: A new step reaches one road only
- **GIVEN** the same chat prepared once for each road
- **WHEN** each road archives its own and a step is missing from one of them
- **THEN** the test of the roads SHALL fail, naming the road and the effect

#### Scenario: A message lands on a chat already archived
- **GIVEN** an archived chat, its unread at zero
- **WHEN** a message is written in it afterwards
- **THEN** its unread SHALL stay where it was, since nobody opens the chat again to clear it
