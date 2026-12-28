### Requirement: SUBAGENT-43 — The person's words reach a sub-agent whole

The delegation paragraph given to an agent that may spawn a sub-agent SHALL tell it that, when the work comes from a person, their message goes into the mandate whole and quoted beside the objective, and that a summary never replaces it. The server SHALL also quote that message under the mandate itself, unless the mandate already carries it, so that the agent following the instruction is not what the words depend on. Both servers SHALL give the same words.

#### Scenario: Work that comes from a person's message
- **GIVEN** an agent with `spawn_agent` whose work comes from what a person wrote
- **WHEN** it reads how to write a mandate
- **THEN** it is told to quote that message whole, not to summarize it

#### Scenario: a parent that summarizes
- **GIVEN** a chat where the person wrote a message and the agent spawns with a summary of it
- **WHEN** the server starts the sub-agent, on either server
- **THEN** the mandate SHALL carry the message quoted under it, the message the card was born from in a card's chat
- **AND** a row written by a machine or another agent SHALL NOT be quoted as the person's
