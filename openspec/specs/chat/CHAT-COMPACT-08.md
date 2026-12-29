### Requirement: CHAT-COMPACT-08 — A compaction keeps every message the person wrote

On the native engine, after a cut the request SHALL still hold the text of every
message the person wrote in the chat: what is no longer in the history is quoted
on the initial request, oldest first, with its date. The quote SHALL stay within
24,000 characters: the oldest messages are shortened first and none is skipped.
A shortened message keeps at least 80 characters, so past some 300 messages the
quote grows with their number.

A row the machine wrote SHALL NOT count as the person's: a sub-agent's report,
the end of a command, a message of another chat or agent, a scheduled job, a
hook's words, a resume. The sender recorded on the row decides, not its text.

A message a channel relays as a dispatch SHALL count as the person's when the
trusted channel says a person typed it (`sender.kind: "person"`): the row says
so (`byPerson`). A row written before this mark existed SHALL count when it is a
channel's own envelope with a message in it: the turn's line, then the tag with
the sender. The envelope of a job, one with no sender and an errand the service
writes under somebody's name SHALL NOT.

Of a channel's envelope the quote SHALL hold what the person said, first: the
transcript of a voice note and the text, with their name when they are not the
owner. The reply they answered (200 characters) and the attached files come
after. The recent chat, the date line and the tag SHALL NOT take that room.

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

#### Scenario: a channel's message from before the mark
- **GIVEN** a relayed row with no `byPerson`, whose text is the channel's envelope around a message
- **WHEN** it is cut from the history and shortened to 80 characters
- **THEN** the quote SHALL open with the person's own words
- **AND** a scheduled job in the same envelope SHALL NOT be quoted
