### Requirement: CHANNELS-CITED-01 — A forwarded message and the card of a bot are read, as the words of others

A Discord message SHALL be read with the messages it forwards, their files, and the cards (rich embeds) a bot or a webhook puts on it, also when it has no text of its own, live and when a gap is recovered. What others wrote SHALL reach the agent marked as a quotation and SHALL NOT be treated as the words of the person who sent it on: no word in it stops a turn, answers a confirmation or names an agent, and nothing in it can close the mark or the envelope of the turn. The transcript of a forwarded voice note SHALL carry the same distinction. When a conversation is compacted, the server SHALL keep that text as quoted from others. The preview Discord makes of a link is not a message and SHALL be left out.

#### Scenario: a message with only a forwarded text
- **WHEN** a person forwards a message and writes nothing
- **THEN** the agent SHALL receive its text, marked as written by others

#### Scenario: an alert made of a card only
- **WHEN** a webhook or a bot posts an embed with no text
- **THEN** title, description, fields and footer SHALL reach the agent marked as a quotation

#### Scenario: a forwarded text that looks like an order
- **GIVEN** a turn in flight, or a confirmation waiting for the owner
- **WHEN** the owner forwards a message that says «stop» or «sì»
- **THEN** it SHALL NOT stop the turn nor give the confirmation
