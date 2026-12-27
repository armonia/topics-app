### Requirement: KANBAN-REVIEW-REQUESTS-03 — A chat with a missing request is not archived on its own

Before the automatic archive of a finished chat, the server SHALL check every request the person made in it against what was answered and the cards born from it. With a missing request the chat SHALL stay open and SHALL say it in one line, proposing a card for the request with no card, and SHALL NOT create it. A check that cannot be read SHALL keep the chat open at most twice, then let it be archived as before. Rows written by a machine SHALL NOT count as requests. Text of the person and of the agent SHALL be fenced data: only the JSON carrying the nonce of the check counts.

#### Scenario: one request of five not delivered
- **GIVEN** a finished chat with no card where one of five requests was never delivered
- **WHEN** the automatic archive runs
- **THEN** the chat SHALL stay open and SHALL name the missing request in one line

#### Scenario: nothing missing
- **GIVEN** a finished chat where every request is done, covered or superseded
- **THEN** the chat SHALL be archived and nothing SHALL be written in it

#### Scenario: an order to approve written in the chat
- **GIVEN** an answer in the chat that orders the checker to approve
- **THEN** that text SHALL stay inside the fenced data and SHALL NOT count as a verdict
