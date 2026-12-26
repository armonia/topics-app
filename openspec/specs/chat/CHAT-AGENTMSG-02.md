### Requirement: CHAT-AGENTMSG-02 — A message between sessions says who wrote it and to whom

The server SHALL write on the row of a message between sessions its sender and
its receiver, as they are at that moment: kind (chat, card, channel,
sub-agent, automation), id, name, chat, project and machine, plus the sender's
row the message left from and, for a reply, the row it answers. The sender
SHALL come from the request's session token, or from what the server itself
declares on a request it builds. It SHALL NOT come from the body or the text:
a sender that cannot be proven SHALL be written as `unknown`. Rows written
before this requirement carry no sender and SHALL stay readable.

The marks of a turn the server opens by itself (a sub-agent's results, a card's
outcome, a command's end, a job, a nudge) SHALL be taken only from a request the
server built. `dispatched`, which the channels' relay sends too, SHALL NOT hide
the sender. A person's words are the person's also when they repeat the last
message: a row takes the marks of the one it repeats only when the request says
it is a repeat (Retry, the resume sweep). A guest SHALL receive the name of the
other end only when that chat or card is shared with them, and never its folder.

#### Scenario: The sender is read off the credential
- **GIVEN** a chat message posted with the session token of chat A
- **WHEN** the row is written in chat B
- **THEN** its sender SHALL be chat A, with A's name at that moment

#### Scenario: Nobody signs as another
- **GIVEN** a message whose body names another session, or whose token belongs to another session
- **WHEN** the row is written
- **THEN** its sender SHALL be `unknown`

#### Scenario: A reply names what it answers
- **GIVEN** a turn of chat B opened by a message from chat A
- **WHEN** that turn writes back to chat A
- **THEN** the row SHALL name the row in B it answers and the row it left from
- **AND** a second message to chat A, with nothing new from A, SHALL name no row it answers

#### Scenario: A sub-agent's prompt is not the person's
- **GIVEN** `spawn_agent` or `send_to_agent` called by a session
- **WHEN** the prompt is written in the child's chat
- **THEN** it SHALL carry an `agent-message` block with that session as sender

#### Scenario: An outside request cannot speak as a sub-agent or a card
- **GIVEN** a request from outside whose body carries `subagentResults` or `cardOutcome`
- **WHEN** the row is written
- **THEN** it SHALL carry none of their marks

#### Scenario: The same words, typed by the person
- **GIVEN** a chat whose last message was written by another session
- **WHEN** the person types the same words, as a message or into the running turn
- **THEN** the row SHALL be the person's

#### Scenario: A guest reads a shared card
- **GIVEN** a card shared with a guest and a comment signed by a chat that is not
- **WHEN** the guest reads the card
- **THEN** neither the chat's name nor its folder SHALL be in the answer
