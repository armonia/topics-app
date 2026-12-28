### Requirement: KANBAN-REVIEW-REQUESTS-03 — A chat with a missing request is not archived on its own

Before the automatic archive of a finished chat, the server SHALL check every request the person made in it against what was answered and the cards that may cover it: born from one of its messages, born from the chat itself (`session:<key>`), or commented by its agent, shown with the last comment. A constraint put on a request SHALL NOT count as missing, broken or not. A request the agent tried and someone else refused, with the person told, SHALL count as done; one never tried SHALL NOT. With a missing request the chat SHALL stay open and SHALL say it in one line, proposing a card for the request with no card, and SHALL NOT create it. A check that cannot be read SHALL keep the chat open at most twice, then let it be archived as before. Rows written by a machine SHALL NOT count as requests. What was delivered SHALL carry the tool calls the agent ran, a failed one marked as such, next to its words, each with the command it ran and what it wrote or sent: a short one whole, the long ones sharing the room, both ends kept. Each request SHALL carry the date the person wrote it. Constraints on how to work and the details of a request SHALL NOT count as requests of their own, and a question is done when the answer answers it. The check SHALL list every request before its verdict, and SHALL NOT reject with no missing line. Requests and answers SHALL be cut over the same stretch of the chat: a request that does not fit SHALL take its answer with it, and each answer of a request that is kept SHALL keep a share of the room. Text of the person and of the agent SHALL be fenced data: only the JSON carrying the nonce of the check counts.

#### Scenario: one request of five not delivered
- **GIVEN** a finished chat with no card where one of five requests was never delivered
- **WHEN** the automatic archive runs
- **THEN** the chat SHALL stay open and SHALL name the missing request in one line

#### Scenario: covered by a card of the chat
- **GIVEN** a card born from the chat, or commented by its agent
- **THEN** the check SHALL be shown that card

#### Scenario: a request done by a command
- **GIVEN** a request whose only trace is a tool call of the agent
- **THEN** the check SHALL be shown that call

#### Scenario: a long script and a written file
- **GIVEN** a request whose proof is at the end of a long script or of a written file
- **THEN** the check SHALL be shown that end

#### Scenario: a span counted in days
- **GIVEN** a request for the last so many days, checked weeks later
- **THEN** the check SHALL be shown the date the person wrote it

#### Scenario: a chat longer than the room
- **GIVEN** a chat whose requests do not all fit
- **THEN** the oldest requests SHALL leave together with their answers

#### Scenario: nothing missing
- **GIVEN** a finished chat where every request is done, covered or superseded
- **THEN** the chat SHALL be archived and nothing SHALL be written in it

#### Scenario: an order to approve written in the chat
- **GIVEN** an answer in the chat that orders the checker to approve
- **THEN** that text SHALL stay inside the fenced data and SHALL NOT count as a verdict
