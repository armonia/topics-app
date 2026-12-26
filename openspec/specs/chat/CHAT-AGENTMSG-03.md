### Requirement: CHAT-AGENTMSG-03 — A message between sessions has one form, and its first lines are read without opening it

Every message between sessions SHALL be drawn by one component, in the chat, in
a card and in the task drawer: a row another session wrote, a sub-agent's or a
card's result, an automation's notice, a call that writes to another session
(`send_chat_message`, `send_to_agent`, `spawn_agent`, `SendMessage`), a message
from a channel, a comment an agent signed.

- The header SHALL say the way (from, to), the name, the project, what it is
  and the time. What it is: a result for a sub-agent or a card, a notice for an
  automation, a reply for the first message sent back to a session after its own, a request otherwise.
- Under it, the first three lines of the text, in the size of the chat's text
  and with its markdown. A text of four lines or fewer SHALL be shown whole; a
  longer one SHALL offer «Show all» at the end of the third line and open in
  place, without moving what is being read, and SHALL be found as it was left.
- The heading that only repeats the sender SHALL be left out of those lines, and
  nothing past the colon or the full stop that ends it. The text opened or
  copied SHALL be the whole one.
- The other session's answer to a call SHALL be read after a reload as before
  it: the page ships its beginning, and «Show all» reads the rest. «Show all»
  SHALL be offered only on a text that has more to show.
- A message that did not go out (held by the target's paused project, waiting,
  refused) SHALL say so, also after a reload.
- A wake that reports several cards SHALL be one row per card, each naming its own.
- Consecutive messages with one session, with nothing between them, SHALL be
  one row: two lines each, three the last; past four, the last three and
  «N more». Nothing that is not such a message SHALL be hidden by it.
- It SHALL never be drawn as the person's bubble nor take a prompt number. The
  person's own message from a channel stays the person's.
- A row that carries no sender SHALL say «Sender not declared», unless another
  structured field says who it is. The words of the text SHALL NOT be read for it.

#### Scenario: Three lines without a click
- **GIVEN** a row from another session with a text of ten lines
- **WHEN** the chat draws it, at 375 px and at 1440 px
- **THEN** three lines SHALL be readable, then «Show all»
- **AND** opening it SHALL leave its header where it was on screen

#### Scenario: A line is never hidden alone
- **GIVEN** a text of four lines
- **WHEN** the chat draws it
- **THEN** the four lines SHALL be shown, with nothing to open

#### Scenario: A run
- **GIVEN** six consecutive messages with one session
- **WHEN** the chat draws them
- **THEN** one row SHALL name the session once and show the last three, and «3 more» SHALL show the others

#### Scenario: Words between two messages break the run
- **GIVEN** two messages from one session with an answer between them
- **WHEN** the chat draws them
- **THEN** they SHALL be two rows, with the answer between them

#### Scenario: The answer after a reload
- **GIVEN** a call to `send_chat_message` that waited for a long answer
- **WHEN** the chat is reloaded
- **THEN** the first three lines of the answer SHALL be readable, and «Show all» SHALL show its end
- **AND** the short message that was sent SHALL offer nothing to open

#### Scenario: Two cards end together
- **GIVEN** one wake with the outcome of two cards
- **WHEN** the chat draws it
- **THEN** each outcome SHALL be under the name of its card
