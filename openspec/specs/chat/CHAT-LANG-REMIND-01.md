### Requirement: CHAT-LANG-REMIND-01 — The native engine's language reminder rides on the person's words only

The native engine SHALL append its language reminder to a message that carries
words of a person: the message that opens the turn, and words added while the
turn runs. A round that carries only tool results SHALL NOT repeat it.

#### Scenario: three rounds of tools, one reminder

- **GIVEN** a turn with a language reminder
- **WHEN** the model asks for tools three times before answering
- **THEN** the history holds the reminder once

#### Scenario: words added while the turn runs

- **GIVEN** a turn with a language reminder
- **WHEN** a person adds words between two tool rounds
- **THEN** the reminder follows those words
