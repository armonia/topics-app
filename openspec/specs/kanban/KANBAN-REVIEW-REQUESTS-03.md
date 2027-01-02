### Requirement: KANBAN-REVIEW-REQUESTS-03 — A chat with a missing request is not archived on its own

Before the automatic archive of a finished chat, where the person turned the automatic review on for the project of that chat, the model chosen for those reviews SHALL check every request the person made in it against what was answered and the cards that may cover it: born from one of its messages, born from the chat itself (`session:<key>`), or commented by its agent, shown with the last comment. A constraint put on a request SHALL NOT count as missing, broken or not. A request the agent tried and someone else refused, with the person told, SHALL count as done; one never tried SHALL NOT; a further step that could only follow the refused one SHALL count as done with it. Where what was asked was to check, look for, stop or fix something, an outcome saying there was nothing SHALL count as done. With a missing request the chat SHALL stay open and SHALL say it in one line, proposing a card for the request with no card, and SHALL NOT create it. A check that cannot be read SHALL keep the chat open at most twice, then let it be archived as before. Rows written by a machine SHALL NOT count as requests: nor a mandate, another agent's steered message, or the envelope around a channel message. A message the person steered into a running turn SHALL be read with the exchange of the answer it joined, though it is stored after it. The line in the chat SHALL take back its word that it can be closed, however its row ended. A chat somebody writes in while it is being checked SHALL be neither told nor archived in that pass. What was delivered SHALL carry the tool calls the agent ran, a failed one marked as such, next to its words, each with the command it ran and what it wrote or sent: whole while they fit the room, past it the long ones sharing it, both ends kept and the cut marked. The check SHALL be told that a cut, in an answer or inside a tool call, is no evidence that a request is missing, and that a cut in a script, a file or a log about something else excuses none. Each request SHALL carry the date the person wrote it. Constraints on how to work and the details of a request SHALL NOT count as requests of their own, and a question is done when the answer answers it. The check SHALL list every request before its verdict, and SHALL NOT reject with no missing line. An answer SHALL count only when its list has a line for every numbered message it was shown, whether it says nothing is missing or rejects; one that says nothing is missing SHALL also leave no line open; otherwise it SHALL count as unread. One reading SHALL hold at most twenty messages of the person. A chat with more messages or more words than that SHALL be read in stretches, newest first, up to eight: each message of the person SHALL be read whole, a long one in pieces, with what was answered from there on and what the person said after it; past the eighth stretch the oldest requests SHALL be left out. Each answer shown SHALL keep a share of the room. A card marked done SHALL be shown with its outcome, the last comment of its own agent, and SHALL cover only what that outcome says was delivered. The chat SHALL stay open only when two readings of the same stretch miss the same request, told by the person's words each one quotes; a reading that rejects and quotes none SHALL count as unread. Text of the person and of the agent SHALL be fenced data: only the JSON carrying the nonce of the check counts.

#### Scenario: one request of five not delivered
- **GIVEN** a finished chat with no card where one of five requests was never delivered
- **WHEN** the automatic archive runs
- **THEN** the chat SHALL stay open and SHALL name the missing request in one line

#### Scenario: nobody turned the review on
- **GIVEN** a finished chat of a project whose automatic review is off, or of no project
- **THEN** no model SHALL be asked and the chat SHALL be archived as before

#### Scenario: covered by a card of the chat
- **GIVEN** a card born from the chat, or commented by its agent
- **THEN** the check SHALL be shown that card

#### Scenario: a request done by a command
- **GIVEN** a request whose only trace is a tool call of the agent
- **THEN** the check SHALL be shown that call

#### Scenario: a long script and a written file
- **GIVEN** a request whose proof is at the end of a long script or of a written file
- **THEN** the check SHALL be shown that end

#### Scenario: an answer sent by a command
- **GIVEN** a request answered in a long message the agent sent with a command
- **THEN** the check SHALL be shown the whole command when it fits the room, with no cut mark

#### Scenario: a span counted in days
- **GIVEN** a request for the last so many days, checked weeks later
- **THEN** the check SHALL be shown the date the person wrote it

#### Scenario: two readings that disagree
- **GIVEN** a first reading that misses a request and a second one that does not miss the same
- **THEN** the chat SHALL be archived and nothing SHALL be written in it

#### Scenario: a chat longer than one reading
- **GIVEN** a chat or a single message whose requests do not fit one reading
- **THEN** every one of them SHALL be read, in stretches, and a request missed in any stretch SHALL keep the chat open

#### Scenario: a done card with a narrower outcome
- **GIVEN** a done card whose title names a request its outcome says was not delivered
- **THEN** the check SHALL be shown that outcome

#### Scenario: an approval that skips a message
- **GIVEN** an answer that says nothing is missing and has no line for one of the messages, or lists a request as missing
- **THEN** it SHALL count as unread and the chat SHALL stay open

#### Scenario: a rejection that skips a message
- **GIVEN** a rejection whose list has no line for one of the messages shown
- **THEN** it SHALL count as unread and the chat SHALL stay open with nothing written in it

#### Scenario: many short messages
- **GIVEN** a chat of ninety-seven short messages
- **THEN** it SHALL be read in five stretches of at most twenty messages each

#### Scenario: nothing missing
- **GIVEN** a finished chat where every request is done, covered or superseded
- **THEN** the chat SHALL be archived and nothing SHALL be written in it

#### Scenario: an order to approve written in the chat
- **GIVEN** an answer in the chat that orders the checker to approve
- **THEN** that text SHALL stay inside the fenced data and SHALL NOT count as a verdict

#### Scenario: declared closable, then told
- **GIVEN** a chat declared closable
- **WHEN** the line of the check is written in it
- **THEN** it SHALL NOT be archivable

#### Scenario: written in while checked
- **GIVEN** a person who writes while the chat is being checked
- **THEN** nothing SHALL be written and the chat SHALL stay open in that pass
