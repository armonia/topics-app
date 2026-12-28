### Requirement: CHAT-COMPACT-08 — A compaction keeps every message the person wrote

On the native engine, after a cut the request SHALL still hold the text of every
message the person wrote in the chat: what is no longer in the history is quoted
on the initial request, oldest first, with its date. The quote SHALL stay within
24,000 characters: the oldest messages are shortened first and none is skipped.

A row the machine wrote SHALL NOT count as the person's: a sub-agent's report,
the end of a command, a message of another chat or agent, a scheduled job, a
hook's words, a resume. The sender recorded on the row decides, not its text.

Both servers, the Rust engine and `turn-host` SHALL behave the same.

#### Scenario: a cut in a chat full of notices
- **GIVEN** a chat with 40 messages of the person, then 5 automatic notices, past the threshold
- **WHEN** the history is compacted
- **THEN** the request to the model SHALL contain all 40 texts of the person
- **AND** no notice SHALL be quoted as theirs

#### Scenario: more words than the budget
- **GIVEN** messages of the person that together pass 24,000 characters
- **WHEN** the history is compacted
- **THEN** the oldest SHALL be shortened first and every one SHALL still be quoted
