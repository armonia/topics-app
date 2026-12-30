### Requirement: CHANNELS-STEER-02 — A final answer that comes late rings as a new message

When the final text of a turn is ready more than 60 seconds after the turn first
showed a progress message, the progress message SHALL be removed and the text
SHALL leave as a new message, never as an edit of the message already shown, on
every channel that edits. Within 60 seconds the text SHALL keep being written
into the progress message, with no second copy. A removal that fails SHALL NOT
hold the answer back.

#### Scenario: the answer comes more than a minute after the first progress
- **GIVEN** a turn that showed a progress message on Discord, WhatsApp or Telegram
- **WHEN** its final text is ready 90 seconds later
- **THEN** the progress message is removed and the answer is one new outbox message

#### Scenario: the answer comes at once
- **GIVEN** a turn that showed a progress message
- **WHEN** its final text is ready within 60 seconds
- **THEN** the progress message is edited into the answer and nothing else is queued
