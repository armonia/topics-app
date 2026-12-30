## Purpose

How the channels service shows work to people: the name a running job carries
in its notices, and how a long message is cut into chunks. Both failed on a
real job: notices said "the launched job" while the sub-agent already had a
clear name, and a long result lost its decision list when it was split.

### Requirement: CHANNELS-01 — A job takes the real name of its sub-agent, even if it arrives late

A running job SHALL be labelled with the name of its sub-agent. A label that
carries no information (the generic "launched job" wording, an empty string,
or a stray marker such as `12)`) SHALL be replaced as soon as a live-work
entry with a real name appears, on any later tick, not only at registration.
A label that is already meaningful SHALL NOT be overwritten.

#### Scenario: the name arrives after the job was registered
- **GIVEN** a job registered with a generic label
- **WHEN** the next tick sees a live-work entry carrying a real name
- **THEN** the job label becomes that name and later notices use it

### Requirement: CHANNELS-02 — A long message is split without losing a line or leaving a fence open

A message over the channel limit SHALL be cut outside code blocks when a
boundary exists there, SHALL keep every line (concatenating the chunks gives
back all the original lines), and SHALL close a code fence at the end of a
chunk and reopen it at the start of the next when a cut inside the block is
unavoidable, so no chunk has an unbalanced fence.

#### Scenario: long message with a code block and a numbered list
- **GIVEN** a message over 2000 characters with a fenced block and a list
- **WHEN** it is split for sending
- **THEN** no list line is missing and every chunk has balanced fences

### Requirement: CHANNELS-03 — A channel failure that was closed stays closed

Three channel failures SHALL stay covered by a regression test: private
Discord messages lost after a connection gap (the recovery rereads every
private chat, including those only seen as stopped messages), double sends
after a restart or from a superseded turn (a message left in `sending` is
restored once and a duplicate of an old turn is dropped), and WhatsApp alerts
that never left (health reports a message stuck in the queue for over fifteen
minutes).

#### Scenario: a cure is taken out
- **GIVEN** one of the three cures removed from the channels service
- **WHEN** its regression test runs
- **THEN** the test fails

### Requirement: CHANNELS-04 — Tests never reach the production Topics server, the real data folder or the Keychain

In a test build, `engine::call` SHALL refuse the default local Topics address
(port 3333 on a loopback host) with a message starting with `GUARD:` before
any connection is opened. Without `engine.json` the Topics base address SHALL
be an error carrying `GUARD: no engine.json` instead of a silent fallback on
127.0.0.1:3333. The data folder SHALL default to a fresh temporary folder and
the installed service folder SHALL be refused; a `JC_SECRETS_DIR` outside the
temporary folder SHALL be refused; the Keychain lookup SHALL be skipped.

#### Scenario: a test calls the engine without engine.json
- **GIVEN** a test data folder with no `engine.json` and Topics running on 3333
- **WHEN** the test resolves the Topics base and calls the production address
- **THEN** both fail with the guard message and a local probe receives no request

### Requirement: CHANNELS-PROGRESS-01 — A progress line says where the work stands, not the raw log

A progress line of a running job SHALL tell the person waiting where the work
stands. A new job of the same work (same turn, same agent, a relaunch, or the
same group within 30 minutes) SHALL inherit the work's start, name and
estimate, so the clock counts from the work and a higher estimate is told as
revised. The step SHALL be a readable sentence: no file paths, ISO times, tool
names or machine load; a provider quota that ran out SHALL be told as what
stops the work and until when, in local time. Past the estimate the line SHALL
say so once and then what the work is still doing.
A delivery time told to the chat SHALL be the estimate of the work: the last one
said wins over any duration given before, and belongs to the work of the turn
that said it; said by no such turn, it counts only if one work runs in the thread.

#### Scenario: a delivery moved after the estimate
- **GIVEN** the only running work of a thread, with an estimate
- **WHEN** a message to the thread says the delivery slips to a later clock time
- **THEN** the next progress line says how long is left to that time

#### Scenario: a second agent continues the same work
- **GIVEN** a job of a work already announced with a name and an estimate
- **WHEN** a new job of the same work reaches its first progress line
- **THEN** the line carries the work's name, the time since the work started and its estimate

#### Scenario: a quota error is the last step
- **GIVEN** a job whose last step is a provider usage-window error with an ISO reset time
- **WHEN** its progress line is written
- **THEN** the line says the work is stopped by the quota and when it resumes, in local time, with no ISO time

### Requirement: CHANNELS-STEER-01 — An answer to a message joined into a running turn rings as a new message

When a message joins a turn that already showed a message in the chat (a
progress message growing by edits), the turn's final text SHALL leave as a new
message in the outbox, never as an edit of the message already shown: an edit
on Discord, WhatsApp or Telegram notifies nobody and stays above, out of view.
The first progress message counts even after a channel renews it. A turn with
no joined message keeps streaming its final text into its own progress message.

#### Scenario: the person writes while the turn runs
- **GIVEN** a turn whose first output is already in the chat
- **WHEN** a message from the person joins the turn and the turn answers it
- **THEN** the answer is a new outbox message and no edit of the earlier message carries it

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

### Requirement: CHANNELS-RELIABILITY-01 — Red channel thresholds wait for a person on the board

When the channel threshold check has a Topics board configured, each red
threshold SHALL appear on that board in review with a question that says when
it was first detected. Repeated checks SHALL leave one open card per threshold.
When the text of a red threshold changes, the question of its open card SHALL be
rewritten without changing the card status; an unchanged text SHALL NOT write.
When a threshold turns green, only its own card SHALL close. When a threshold
returns red within the configured recurrence window, the same card SHALL return
to review with its question restored. A failed board sync SHALL have a distinct
exit code from red or green so the scheduled caller can detect it and retry.
Without a board configuration, the check SHALL only report its thresholds.

#### Scenario: a real threshold goes red, green and red again
- **GIVEN** two different red thresholds and a configured Topics board
- **WHEN** the check runs twice, one threshold turns green and then the other turns green
- **THEN** each threshold has only one card, and only its own recovery closes it
- **WHEN** the second threshold returns red within the board's recurrence window
- **THEN** the same card returns to review with a question saying when the new red began

#### Scenario: a chat turn registers background work after closing
- **GIVEN** a chat turn that closed within thirty minutes of arrival
- **WHEN** a background job is registered later against that turn
- **THEN** the late registration SHALL NOT extend the measured chat turn or trigger the stalled-turn threshold

#### Scenario: Topics is temporarily unavailable at recovery
- **GIVEN** a previously red threshold is green and Topics fails to accept the update
- **WHEN** the check runs with board sync enabled
- **THEN** it reports the green threshold and exits with status 2 so the next run can retry closing the card

#### Scenario: the board state file cannot be read
- **GIVEN** a threshold remains red, its card is open and the local state file is unreadable or corrupt
- **WHEN** the check runs with board sync enabled
- **THEN** it starts with empty state, finds the open card by fingerprint and restores its saved reference without a duplicate

#### Scenario: Topics replies with a value other than a JSON object
- **GIVEN** Topics replies with a JSON array to a card creation or status update
- **WHEN** the check runs with board sync enabled
- **THEN** it reports the sync error and exits with status 2 without recording that transition as successful
