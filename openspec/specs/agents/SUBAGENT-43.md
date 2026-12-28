### Requirement: SUBAGENT-43 — The person's words reach a sub-agent whole

The delegation paragraph given to an agent that may spawn a sub-agent SHALL tell it that, when the work comes from a person, their message goes into the mandate whole and quoted beside the objective, and that a summary never replaces it. Both servers SHALL give the same words.

#### Scenario: Work that comes from a person's message
- **GIVEN** an agent with `spawn_agent` whose work comes from what a person wrote
- **WHEN** it reads how to write a mandate
- **THEN** it is told to quote that message whole, not to summarize it
