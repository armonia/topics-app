### Requirement: OPENQ-06 — Questions that stop the agent share the deck

The system SHALL draw an `ask_user_question` form in the same deck, as its front card, marked as the agent waiting for the answer, once the question is complete; the transcript SHALL keep only a pointer to the box while it is open. Plan approval, the actions panel and schema elicitations stay in the transcript.

#### Scenario: Blocking ask on top of three open questions

- **GIVEN** three open questions and one blocking ask
- **WHEN** the chat is shown
- **THEN** the blocking ask is the only whole card, the counter reads «1 of 4», and answering it brings up the next card
