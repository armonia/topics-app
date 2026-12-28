### Requirement: CHAT-COMPACT-08 — A compaction keeps every message the person wrote

On the native engine, after a cut the request SHALL still hold the text of every
message the person wrote in the chat: what is no longer in the history is quoted
on the initial request, oldest first, with its date. The quote SHALL stay within
24,000 characters: the oldest messages are shortened first and none is skipped.

A row the machine wrote SHALL NOT count as the person's: a sub-agent's report,
the end of a command, a message of another chat or agent, a scheduled job, a
hook's words, a resume. The sender recorded on the row decides, not its text.

A message a channel relays as a dispatch SHALL count as the person's when the
trusted channel says a person typed it (`sender.kind: "person"`): the row says
so (`byPerson`). Rows written before this mark existed cannot be told apart from
the board's envelope.

Next to each quoted message the quote SHALL name the files (images, video,
audio, PDF, HTML) the replies since the person's previous message named, the
last three at most, so that a «yes, this one» keeps what it was said about. No
word of the message decides it.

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

#### Scenario: a yes about a delivered file
- **GIVEN** a reply that names a video, then the person writes «wow»
- **WHEN** both are cut from the history
- **THEN** the quote of «wow» SHALL name that video's path

#### Scenario: a person writing from a channel
- **GIVEN** a message a channel dispatched with `sender.kind: "person"`
- **WHEN** it is cut from the history
- **THEN** it SHALL be quoted as the person's
- **AND** a dispatch with no such sender SHALL NOT be
