### Requirement: CHANNEL-ROW-03 — What is new in a channel counts like a chat

A channel SHALL count as read when the end of its reading is on screen in a window the person is looking at, on every device of the person. A channel seen for the first time SHALL start as read. The row SHALL say that there is something new, and its page how many messages; the project's row and tab SHALL count one for each channel with something new, beside the lit chats, without the full colour kept for what waits for the person. After a reload the first frame SHALL be the last one known on the device, «not connected» included.

#### Scenario: two messages in one channel
- **GIVEN** a project folded in the column
- **WHEN** two people write in one of its channels
- **THEN** the project counts one, and its name is in the number's tooltip

#### Scenario: a reload with the server silent
- **GIVEN** the column with a channel not connected
- **WHEN** the page is reloaded and the server does not answer yet
- **THEN** the row is there, named and not connected, from the first frame
