### Requirement: OPENQ-12 - The agent sees its open questions on every turn

The system SHALL list to the agent, on every turn of the chat, lean ones included, the open questions of that chat with their id, their age and the recommended option, and SHALL tell it to withdraw the ones overtaken or already being carried out.

#### Scenario: A question overtaken by the work

- **GIVEN** a question pinned two hours earlier whose recommended option the agent is carrying out
- **WHEN** another turn of the chat starts
- **THEN** the agent's context names the question by id and asks to withdraw it
