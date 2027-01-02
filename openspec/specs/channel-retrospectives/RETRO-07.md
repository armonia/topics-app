### Requirement: RETRO-07 — The jobs of guests are looked at apart, in a chat that can do nothing

The turns of guests run behind the wall, outside Topics: there is no chat to
copy, and what they write is text of strangers. With `retrospectives.guests`
on, their lines are kept, divided and looked at by the same rules, never
together with the lines of anybody else.

#### Scenario: Off unless asked
<!-- @covers RETRO-07 -->
- **GIVEN** `guests` not set, even with `chats` set to `*`
- **THEN** nothing of guests SHALL be kept or looked at, lines kept while it was on included, and the log SHALL say why once per chat (RETRO-05)

#### Scenario: Guests and others in one chat
<!-- @covers RETRO-07 -->
- **GIVEN** `guests` on, and one conversation or one thread where guests and others both write
- **WHEN** its lines are kept, divided and looked at
- **THEN** the lines of guests, in and out, SHALL be marked `walled`
- **AND** no day given to the model, no job and no retrospective SHALL hold lines of both
- **AND** `retro_runs.walled` SHALL say which retrospectives are about guests

#### Scenario: A chat with no tools instead of a copy
<!-- @covers RETRO-07 -->
- **WHEN** a job of guests is ready
- **THEN** a new Topics chat SHALL be asked with an empty list of tools (CHAT-FORK-06), named like a copy plus `guestMark`
- **AND** it SHALL be registered as quiet before its first message, and SHALL get none if that fails
- **AND** if Topics does not confirm the empty list, it SHALL be archived without a message, its retrospective SHALL end as failed, and the next ones SHALL go on

#### Scenario: What guests wrote is data
<!-- @covers RETRO-07 -->
- **WHEN** the question is written
- **THEN** the text of the job, its title, corrections and the outcome before SHALL be in one block declared as written by strangers, which no message can close
- **AND** past `guestChars` the middle SHALL go, with the number of lines left out, while the beginning and the end stay
- **AND** a path written as `@/path` SHALL attach no file

#### Scenario: Nothing of the owner in the title
<!-- @covers RETRO-07 -->
- **GIVEN** a thread whose title may come from somebody who is not a guest
- **THEN** a job of guests there SHALL be named only from its own lines

#### Scenario: Nothing goes back
<!-- @covers RETRO-07 -->
- **WHEN** the retrospective ends
- **THEN** its outcome SHALL be only in `retro_runs` and in its Topics chat: no message queued, no turn, no job

#### Scenario: A database from before
<!-- @covers RETRO-07 -->
- **GIVEN** the tables without `walled`
- **WHEN** the service starts
- **THEN** the column SHALL be added and every row kept, as not of guests
