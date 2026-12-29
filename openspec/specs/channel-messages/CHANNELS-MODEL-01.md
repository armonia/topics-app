### Requirement: CHANNELS-MODEL-01 — A turn asked on a family alias runs on that family

A turn whose model is a Claude family alias (`opus`, `sonnet`, `haiku`,
`fable`), with or without a provider prefix, SHALL start the CLI with that
alias, which resolves to the newest version of the family. A model that is not a
Claude model SHALL fall back to the configured one. The line that tells the chat
which model answers SHALL call an alias the newest version of its family, never
a version of its own.

#### Scenario: a channel set on `opus`
- **GIVEN** a turn whose model is `opus` or `anthropic/sonnet`
- **WHEN** the engine starts the CLI
- **THEN** `--model` is `opus` or `sonnet`, not the configured model

#### Scenario: the chat asks which model it is
- **GIVEN** a chat whose model is `opus`
- **WHEN** the engine writes the model line of the system prompt
- **THEN** the line names the newest version of `opus`; for a `claude-...` id it names the id

A chat in Topics pinned to a numbered version of the family the turn asks for
(`claude-opus-...` for `opus`) SHALL be moved to the family name before the
turn, without counting as activity of the chat. A model of another family SHALL
stay.

#### Scenario: a chat born on a numbered model
- **GIVEN** a chat in Topics on `claude-opus-5-6` and a turn whose model is `opus`
- **WHEN** the engine sends the turn
- **THEN** the chat is first set to `opus`, once, and its last update does not move for it

#### Scenario: another family chosen by hand
- **GIVEN** a chat in Topics on `claude-sonnet-5-6` and a turn whose model is `opus`
- **WHEN** the engine sends the turn
- **THEN** the model of the chat is not changed
