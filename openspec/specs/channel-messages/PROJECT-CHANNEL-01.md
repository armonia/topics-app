### Requirement: PROJECT-CHANNEL-01 — A project can show its chat channels, read-only

A project SHALL have a list of chat channels, empty by default, chosen among the chats the channel bridge already follows. The project's settings SHALL list them and show, for the one opened, the latest messages the bridge received in that chat, read-only, through `GET /api/agent-channels/messages?chat=<id>`; the links are kept across reloads and each can be taken away alone. No server or channel is wired in the code, and no new access to the chat service is made. The single channel a project had before SHALL become the first of its list.

#### Scenario: link two channels and read their messages
- **GIVEN** a project with no channel and a bridge that follows two chats
- **WHEN** the person picks both chats in the project's Channels section
- **THEN** both are listed, the opened one shows its latest messages, and after a reload both are still there

#### Scenario: take one channel away
- **GIVEN** a project with two channels
- **WHEN** the person removes one
- **THEN** the other stays linked

#### Scenario: an agent chooses a channel
- **WHEN** a request with an agent credential, or from outside the app, patches `channelChats`
- **THEN** the server answers 403 and keeps the stored list

#### Scenario: a window from before the list
- **WHEN** a project is patched with the old single `channelChat`
- **THEN** the server answers 409 asking to reload, and keeps the stored list

#### Scenario: only a list of chat ids is accepted
- **WHEN** a project is patched with a `channelChats` that is not a list of chat ids
- **THEN** the server answers 400 and keeps the stored list
