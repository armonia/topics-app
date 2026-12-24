### Requirement: CHANNEL-ROW-02 — A click reads the channel, both sides, live

A click on a channel's row SHALL open it to read in one tab, named after the channel: what people wrote and what the agents answered, each message once, oldest first, by day, with the thread it belongs to and without raw ids. Where the answers begin to be kept SHALL be said, when older messages are above. A message or an answer SHALL come in with the page open, and a turn in progress SHALL say who is answering. The tab SHALL have no way to write, and SHALL lead to the channel in its own app when the service knows its address. The channel service's file is only read, and is read with the service stopped too; when it cannot be read the tab SHALL say so, never show an empty channel.

#### Scenario: an answer comes in while reading
- **GIVEN** a channel open to read, with a message being answered
- **WHEN** the agent answers
- **THEN** the answer is added without a reload and «is answering» goes
