### Requirement: CHAT-LANG-REMIND-01 — The language reminder closes the person's message and every round of tool results

On the native engine the language reminder SHALL be the last block of the
person's message and of every round of tool results: the system prompt alone
lost to long runs of English tool output. It stays where it was put, so each
round's cached prefix is the next round's prefix.

#### Scenario: a turn with a tool round

- **GIVEN** a turn that carries a language reminder
- **WHEN** the model calls a tool and reads its result
- **THEN** both the person's message and the round of results end with the reminder
