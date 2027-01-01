## Purpose

A retrospective for every finished job of a chat of the channels service. It
runs on a copy (fork) of the Topics chat of that conversation: the original is
only read, the copy stays in Topics as a normal chat, and no message can leave
from it. Off by default, for any instance: chats, times, cap, model and texts
are configuration.

## Requirements

### Requirement: RETRO-01 — No channel command writes from a quiet session

A copy inherits the instructions of the original on how to write to the
people of the chat, so the stop cannot be an instruction: it is one check at
the entrance of the program, before the dispatch of the commands and before
the compatible command line.

#### Scenario: Every write is refused from the copy
<!-- @covers RETRO-01 -->
- **GIVEN** a Topics session registered in `quiet_sessions`
- **WHEN** a shell of that session runs any command outside the explicit list of reads, the compatible ones and the ones not written yet included
- **THEN** the command SHALL exit non-zero saying why
- **AND** the queue, the background jobs, the promises and the closed threads SHALL NOT change

#### Scenario: The copy has a short list of tools
<!-- @covers RETRO-01 -->
- **WHEN** the copy is made
- **THEN** it SHALL be asked with the configured `tools` (CHAT-FORK-06), so none of its tools starts sub-agents, cards or scheduled jobs, writes to other chats or sends mail
- **AND** the default list SHALL only read: no shell, no skills, no writing of files, no network
- **AND** its instruction SHALL say to look only back: open jobs are not taken up and nothing changes in other systems

#### Scenario: Topics gives a copy without the list
<!-- @covers RETRO-01 -->
- **WHEN** the copy, just made or found again after a cut request, does not carry exactly that list
- **THEN** it SHALL get no message and SHALL be archived
- **AND** its retrospective SHALL end as failed with one line in the log, and the next ones SHALL go on

#### Scenario: The chat that divides a day has no tools
<!-- @covers RETRO-01 -->
- **WHEN** the chat that divides a day into jobs is made
- **THEN** it SHALL be asked with an empty list of tools
- **AND** if Topics does not confirm it, the chat SHALL be archived without a message and the day SHALL be asked again later

#### Scenario: Every other session works as before
<!-- @covers RETRO-01 -->
- **GIVEN** the session of the original chat
- **WHEN** it runs the same commands
- **THEN** they SHALL do what they did before

#### Scenario: The table cannot be read
<!-- @covers RETRO-01 -->
- **GIVEN** a session key in the environment and a `quiet_sessions` table that cannot be read
- **WHEN** a command runs
- **THEN** it SHALL go on with a warning on stderr, because every ordinary chat carries a session key too

#### Scenario: A runtime that does not name the session gets no copy
<!-- @covers RETRO-01 -->
- **GIVEN** a chat on a runtime whose shell does not carry `TOPICS_SESSION_KEY`
- **WHEN** one of its jobs is ready
- **THEN** no copy SHALL be made, and the log SHALL say why

### Requirement: RETRO-02 — The lines of the allowed chats are kept for a few days

#### Scenario: A question, its answer and an explicit send
<!-- @covers RETRO-02 -->
- **GIVEN** the feature on and the chat in the list
- **WHEN** a person writes, the turn answers and the agent sends a message on its own
- **THEN** each line SHALL be kept with its turn, chat, thread, direction, author, quote and time, cut at 2000 characters with a note that says so
- **AND** lines older than `keepDays` SHALL be deleted

#### Scenario: A question of the main channel that starts long work
<!-- @covers RETRO-02 -->
- **GIVEN** a question in the main channel whose turn starts a background job, before or after its answer
- **WHEN** the work gets a thread, written on the turn or only on the job
- **THEN** the question, the short answer left in the channel and the outcome SHALL belong to that thread
- **AND** a line already divided SHALL NOT move, nor the answer to one

#### Scenario: A plain question of the main channel
<!-- @covers RETRO-02 -->
- **WHEN** a question starts no job and its answer stays in the channel
- **THEN** its lines SHALL follow no thread, whatever other threads the channel has

#### Scenario: Off, or a chat not in the list
<!-- @covers RETRO-02 -->
- **WHEN** the feature is off or the chat is not listed
- **THEN** nothing SHALL be written

### Requirement: RETRO-03 — The lines outside a thread are divided into jobs once a day

#### Scenario: A checked answer
<!-- @covers RETRO-03 -->
- **GIVEN** the lines of a past day, the open jobs and those finished in the last 7 days
- **WHEN** the configured model divides them
- **THEN** the jobs SHALL be written only if every message has a place and no id is invented
- **AND** a job finished lately that comes back SHALL keep its key

#### Scenario: A channel that has threads too
<!-- @covers RETRO-03 -->
- **GIVEN** a channel with a plain question answered there and long work in a thread
- **WHEN** its retrospectives run
- **THEN** only the lines outside the thread SHALL be divided, the thread SHALL be one job, and neither SHALL be looked at twice

#### Scenario: An answer that cannot be trusted
<!-- @covers RETRO-03 -->
- **WHEN** the check fails
- **THEN** the model SHALL be asked once more, with the reason
- **AND** if it fails again the day SHALL be left undivided with a line in the log

### Requirement: RETRO-04 — A retrospective starts when the job is really over

#### Scenario: What holds a job back
<!-- @covers RETRO-04 -->
- **GIVEN** a job finished or left, or a thread
- **WHEN** a background job runs, a promise is open, or the last line is younger than `quietHours`
- **THEN** no retrospective SHALL start
- **AND** a thread closed by hand SHALL skip only the wait

#### Scenario: How many
<!-- @covers RETRO-04 -->
- **THEN** one retrospective at a time SHALL run in the whole service, `maxPerDay` a day at most
- **AND** the jobs outside a thread SHALL get one a day per conversation, for every one that is ready

#### Scenario: The chat is working
<!-- @covers RETRO-04 -->
- **WHEN** Topics refuses the copy because a turn is in progress
- **THEN** the job SHALL be tried again at the next round

#### Scenario: A job taken up again
<!-- @covers RETRO-04 -->
- **GIVEN** a job with a retrospective behind it
- **WHEN** a person writes about it again and it ends again
- **THEN** a new retrospective SHALL start, with the outcome of the one before

### Requirement: RETRO-05 — The copy is registered before it is asked, and nothing starts twice

#### Scenario: One round
<!-- @covers RETRO-05 -->
- **WHEN** a retrospective starts
- **THEN** the copy SHALL be registered as quiet before its first message, and SHALL get no message if that fails
- **AND** messages arriving in the original meanwhile SHALL be answered once each
- **AND** at the end the copy SHALL be archived, never deleted, unless its answer has a line that asks for a decision
- **AND** its session key SHALL be kept

#### Scenario: A restart halfway
<!-- @covers RETRO-05 -->
- **WHEN** the service stops while the copy is made or while it answers
- **THEN** the next start SHALL go on with the same copy and the same question

#### Scenario: Topics answers but the copy cannot work
<!-- @covers RETRO-05 -->
- **GIVEN** a copy whose question keeps failing as if Topics were away
- **WHEN** 6 hours have passed since the retrospective began
- **THEN** the failures SHALL be counted and noted, and after three the retrospective SHALL end as failed, so the next ones go on

#### Scenario: Guests
<!-- @covers RETRO-05 -->
- **GIVEN** messages of guests, whose turns run outside Topics, and `guests` not set (RETRO-07)
- **THEN** they SHALL be left out, with one line in the log saying why

### Requirement: RETRO-06 — Off by default, all in the configuration

#### Scenario: A configuration that says nothing
<!-- @covers RETRO-06 -->
- **GIVEN** no `retrospectives`, `enabled` false, or an empty list of chats
- **THEN** no line SHALL be kept, no model asked, no copy made
