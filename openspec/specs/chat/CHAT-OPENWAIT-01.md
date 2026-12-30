### Requirement: CHAT-OPENWAIT-01: The loading rows are for a chat that is late

An opening chat SHALL show its loading rows only once it has been opening for 600 ms.
Before that the pane SHALL be its clean ground, with the last message on it when the
device already holds it: that one is content, and SHALL be painted at once, within the
budget of a click. The rule is one, for every opening: a click, a reload, a tab brought back from its
own window, with its code already here or not, with less motion asked or not.

- the 600 ms SHALL be counted once per opening, from the first moment the pane waits,
  whether for the chat's code or for its messages;
- a chat that is late SHALL show the rows until its messages are painted, with no empty
  pane in between, however late they are;
- the messages SHALL land where they stay, whether the rows were shown or not;
- in a window that is not in use the rows SHALL stay hidden, and their wait SHALL start
  again when it is.

#### Scenario: a chat ready in time
- **GIVEN** a chat never opened on this page, whose messages arrive within 600 ms
- **WHEN** the person opens it
- **THEN** no frame SHALL show the loading rows, and the messages SHALL NOT move

#### Scenario: a slow chat
- **GIVEN** a chat whose messages take 1.8 s
- **WHEN** the person opens it
- **THEN** the loading rows SHALL appear 600 ms after the opening and stay until the messages are there
