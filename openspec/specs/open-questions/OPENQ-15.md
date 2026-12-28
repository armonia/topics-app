### Requirement: OPENQ-15 - The agent sees its open questions on every turn

The system SHALL put in the context of every turn of a chat, lean turns included, the questions still open there: id, age and recommended option, with the instruction to withdraw one the work has overtaken and to keep the others pinned. A chat with no open question SHALL get no such block.

#### Scenario: A question overtaken by the work

- **GIVEN** a chat with an open question
- **WHEN** the next turn starts
- **THEN** the agent's context names the question, its id and its age, and says how to withdraw it
