### Requirement: CHAT-FORK-07 — A limited branch can carry one period and only the text, and says what did not fit

With `tools` (CHAT-FORK-06), `POST /api/topics/:id/fork` SHALL also accept
`from` and `until`, ISO instants with a zone, and `textOnly`. They make a branch
to be read: a retrospective of a chat of months only saw its last days, because
the history was cut to the size of a chat that goes on. Without these fields the
fork is what it was.

#### Scenario: One period, only what was said
- **WHEN** a branch is asked with `from`, `until` or both
- **THEN** it SHALL hold only the rows of that period, and SHALL open with a message of a person
- **AND** with `textOnly: true` it SHALL hold no tool call, result, block, thought or file, and no row left empty

#### Scenario: A request that cannot be served
- **WHEN** a field comes without `tools`, an instant is malformed or the period is reversed, or no message of a person is in it
- **THEN** the answer SHALL be 400 with `tools_required`, `invalid_period` (`invalid_text_only` for `textOnly`) or `empty_period`, and no chat SHALL be made

#### Scenario: The history of a limited chat follows its model
- **WHEN** the session of a limited chat is rebuilt from its rows
- **THEN** its history SHALL be capped to what the window of its model holds, never by the ceiling an agent sets for its own chats
- **AND** 1.78 million characters of text SHALL reach a model of a million tokens whole
- **AND** every other chat SHALL be rebuilt at the size it had before

#### Scenario: It does not fit even so
- **WHEN** what was asked is more than the model holds
- **THEN** the branch SHALL hold only the latest part that fits
- **AND** `forkedFrom.historyFrom` SHALL be the instant of its first row, and SHALL be absent when nothing was left out
