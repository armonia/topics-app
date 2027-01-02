### Requirement: RESUME-07 — The notice of a cut turn asks for the message again only when nobody will send it
A turn cut by an outage (the API does not answer, the process that hosts the agent died) or by the request limit SHALL leave a notice of the server in the chat, never the raw error. When the turn resumes without the person, as the direct answer to their message or on a card in progress, the notice SHALL say that it resumes by itself. Otherwise it SHALL ask for a new message. Asking for it when the resume is about to send it SHALL NOT happen: the work would run twice.

After a turn the request limit cut, a resume SHALL ask the engine of the accounts whether one can serve now, and while none can it SHALL wait without sending the message. When the engine does not say, the resume goes on as for any other cut.

#### Scenario: The API stops answering under a person's turn
- **GIVEN** a turn that answers a person's message
- **WHEN** the API stops answering and the turn ends
- **THEN** the notice says that the turn resumes by itself

#### Scenario: The API stops answering under a turn a wake opened
- **WHEN** the same happens to a turn that answers a row written by the machine
- **THEN** the notice asks for a new message

#### Scenario: Every account is at its limit
- **GIVEN** a turn cut by the request limit, and an engine whose accounts are all limited
- **WHEN** the resume passes
- **THEN** the message is not sent again and no attempt is counted
- **AND** it goes out at the first pass after an account is free
