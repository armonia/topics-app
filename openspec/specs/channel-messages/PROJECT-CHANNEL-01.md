### Requirement: PROJECT-CHANNEL-01 — A project can show one chat channel, read-only

A project SHALL have an optional chat channel, empty by default, chosen among the chats the channel bridge already follows. When set, the project's settings SHALL show the latest messages the bridge received in that chat, read-only, through `GET /api/agent-channels/messages?chat=<id>`; the binding is kept across reloads. No server or channel is wired in the code, and no new access to the chat service is made.

#### Scenario: bind a channel and read its messages
- **GIVEN** a project with no channel and a bridge that follows two chats
- **WHEN** the person picks one chat in the project's Channel section
- **THEN** its latest messages are listed, and after a reload the same chat is still selected

#### Scenario: only a chat id or null is accepted
- **WHEN** a project is patched with a `channelChat` that is not a chat id
- **THEN** the server answers 400 and keeps the stored value
