### Requirement: CHAT-FORK-06 — A chat can be born with a limited list of tools

`POST /api/topics` and `POST /api/topics/:id/fork` SHALL accept `tools`, a list
of names. The chat uses only those, for its whole life, and never sub-agents,
whatever the list says: a child would not be held to it. The limit belongs to
the chat (`chat_tool_limits`), written in the same transaction as the chat, and
it is in `tools` of the topic, so whoever asked can check it was taken. A chat
without it works as always.

It limits the tools of the engine, not what a listed one can do: a chat with
`bash` that sets out to get around the limit still reaches the network, the
files and the API of Topics by hand.

#### Scenario: Only the listed tools
- **GIVEN** a chat born with `tools`, new or forked
- **WHEN** it runs a turn
- **THEN** the turn host SHALL offer only those tools and SHALL refuse a call to any other
- **AND** the sub-agent routes SHALL answer 403 to it
- **AND** a fork of it SHALL be refused with 409 `limited_fork`

#### Scenario: No tools at all
- **WHEN** a new chat is asked with an empty list
- **THEN** its turns SHALL be offered no tool
- **AND** a fork asked with an empty list SHALL be refused with 400

#### Scenario: A list that cannot be read
- **WHEN** the stored list is not a list of names, or reading it fails
- **THEN** the chat SHALL have no tools and the sub-agent routes SHALL refuse it, never all of them
- **AND** only a database without the table, where no list was ever written, SHALL count as no limit

#### Scenario: A runtime that cannot hold the list
- **WHEN** `tools` is asked and the provider that resolves is not the native engine
- **THEN** the answer SHALL be 409 `fork_unsupported`, with nothing written

#### Scenario: The chat stays on the engine that holds the list
- **GIVEN** a limited chat, which is born pinned to the native engine
- **WHEN** a `PATCH` changes its `provider`, or its `topicsRouting`, so that it would run elsewhere
- **THEN** the answer SHALL be 409 `limited_chat`, with nothing changed
- **AND** a change of the model alone SHALL be accepted, and SHALL leave it on that engine

#### Scenario: One message asks for another engine
- **GIVEN** a limited chat
- **WHEN** `POST /api/chat` names another `provider`, for a new turn or a reattach
- **THEN** the answer SHALL be 409 `limited_chat`, before the message is stored and before any provider is asked
- **AND** a message that names the native engine, none, or only a model SHALL go on as before

#### Scenario: The plan of the engine is spent
- **GIVEN** a limited chat whose turn dies on a spent plan
- **WHEN** another provider could take over
- **THEN** the chat SHALL stay on the native engine, unlike a chat without a list
