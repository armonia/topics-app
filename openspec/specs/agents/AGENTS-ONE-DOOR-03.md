### Requirement: AGENTS-ONE-DOOR-03 — The channels in one list, by project

The chats where an agent answers SHALL be listed by project, each with its service, its place, its agent, the last message received and whether it is being answered. A row SHALL open on its rules with what it inherits, its people, its threads, its project and the messages received. Choosing a project SHALL write it on the project and move the row under it; a chat sits under one project at a time. How a choice went, done or refused, SHALL be said on the page.

#### Scenario: a channel gets its project
- **GIVEN** a channel with no project
- **WHEN** the person picks one in its row
- **THEN** the project holds that channel and the row is listed under it
