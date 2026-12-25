# A project's channels in the column

## What

The chat channels linked to a project become rows under it, among its chats (`ChannelRow`). A click opens one tab that reads the conversation, the agents' answers included (`ChannelPane`); it never writes. The server reads the channel service's own file (`channel-feed.ts`) and tells the windows when a linked channel moved (`channel-live.ts`, frame `channels:changed`, no content in it).

## Why

What was agreed with the people of a project was in its Board's settings, received messages only. The person had to leave Topics to read the rest.

## Choices

- One reading tab for all the channels, like the Board: a click on another row changes what it shows.
- What was read is kept under one `ui-state` key, the later reading winning: no migration.
- The Dock and the bell do not count channels: the channel's own app already calls.

Req: CHANNEL-ROW-01
Req: CHANNEL-ROW-02
Req: CHANNEL-ROW-03
