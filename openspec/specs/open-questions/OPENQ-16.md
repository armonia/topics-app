### Requirement: OPENQ-16 — A question somebody else reads never resumes the card's agent

A comment on a card in review whose question block is marked `no-resume` SHALL leave the card in review and resume no agent, and so SHALL the answer that is one of its options, written as a comment or as a send-back, with no line saying the click went nowhere. Words that are not an option SHALL behave as any comment or send-back.

#### Scenario: A script asks and the person presses its button

- **GIVEN** a card in review with an agent, and a script's `no-resume` question on it
- **WHEN** the person answers with an option, from the drawer or from the column
- **THEN** the card stays in review with the answer in its thread, and no agent starts
