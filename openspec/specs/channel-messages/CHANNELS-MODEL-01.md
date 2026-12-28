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
