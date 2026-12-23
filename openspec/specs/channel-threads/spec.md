## Purpose

How the channels service chooses the Discord thread a message goes to: a reply
to a message of the main channel stays in the channel, a follow-up continues
the thread already open for that discourse, and a new thread is opened for long
work (and for the service's own initiative).

## Requirements

### Requirement: CHTHREAD-01 — A follow-up in the main channel reuses the existing thread

Born from the 09/12 report that short follow-ups written in the main channel
each opened a new thread (five threads for one discourse). The reply is not
lost: the main channel keeps one pointer line, which is what the earlier
"every question gets its own thread" rule wanted.

#### Scenario: Five follow-ups on one discourse open no new thread
<!-- @covers CHTHREAD-01 -->
- **GIVEN** a chat with an open thread for a running job, and five short messages written in the main channel about the same discourse
- **WHEN** each is answered
- **THEN** every answer SHALL go to the existing thread with a mention of the author
- **AND** the main channel SHALL get one pointer line per message
- **AND** no new thread SHALL be created

#### Scenario: A genuinely new question is not poured into an older thread
<!-- @covers CHTHREAD-01 -->
- **GIVEN** a question in the main channel unrelated to any open thread
- **WHEN** it is answered
- **THEN** the answer SHALL NOT go into an older thread: it follows CHTHREAD-05

#### Scenario: A running job is not a topic
<!-- @covers CHTHREAD-01 -->
Born from 15/12 in a work channel: a guest talking inside the thread of
an eleven-hour job asked something unrelated in the main channel, and the
answer went into that thread with a pointer.
- **GIVEN** a person with a job still running in a thread they were writing in, and a long message of theirs in the main channel that shares no topic word with that thread
- **WHEN** it is answered
- **THEN** the answer SHALL stay out of the old thread (CHTHREAD-05) and no pointer to it SHALL be written
- **AND** a message on the same work (a topic word of the thread title) or a short status question SHALL still continue the job's thread, with its pointer

#### Scenario: Once the discourse moved to the channel, brevity no longer pulls into a thread
<!-- @covers CHTHREAD-01 -->
- **GIVEN** a person whose newest answer was given in the main channel, after an answer in a thread
- **WHEN** they write a short message in the channel that shares no topic word with that thread
- **THEN** the answer SHALL stay in the channel, with the job of the thread over or still running
- **AND** a message with a topic word of the thread title SHALL still continue the thread

### Requirement: CHTHREAD-02 — Progress lines and child cards follow the thread of their work

#### Scenario: A progress line goes to the thread of the job
<!-- @covers CHTHREAD-02 -->
- **GIVEN** a background job started from a thread
- **WHEN** it posts a progress line
- **THEN** the line SHALL go to that thread, never to the main channel, and the title SHALL NOT be cut inside a parenthesis

#### Scenario: The outcome of a job with no thread opens one thread for the job
<!-- @covers CHTHREAD-02 -->
- **GIVEN** a background job whose own record and whose turn have no thread (18/12 night: a recap written in the main channel)
- **WHEN** it posts its outcome or a progress line
- **THEN** the line SHALL open one thread for that job, later lines SHALL reuse it, and the main channel SHALL stay free of it

#### Scenario: A card born from another card's chat writes in the mother's thread
<!-- @covers CHTHREAD-02 -->
- **GIVEN** a card whose creator topic is the topic of another card
- **WHEN** it sends a message
- **THEN** the message SHALL go to the mother card's thread and no thread SHALL be created

### Requirement: CHTHREAD-03 — Closing a thread as a duplicate moves its jobs

#### Scenario: Jobs of a closed duplicate continue in the kept thread
<!-- @covers CHTHREAD-03 -->
- **GIVEN** a thread closed with `--doppione-di <kept>` that has linked running jobs and queued notices
- **WHEN** it is closed
- **THEN** the jobs and notices SHALL move to the kept thread
- **AND** a job with the same label as one already running or finished there SHALL be cancelled without notice

### Requirement: CHTHREAD-04 — A recap of works that have their threads is split into them

Born from the 18/12 night (outbox 25766): a recap sent with `send-to` from a
turn of another channel opened a thread of its own in a work channel, while
each work it summed up already had its thread there. The person asked why it
was written there instead of in the threads of the works.

#### Scenario: A send-to recap spanning several work threads is refused with them
<!-- @covers CHTHREAD-04 -->
- **GIVEN** a channel with two or more threads active in the last day, and a `send-to` with no thread whose text shares a topic word with the titles of two or more of them
- **WHEN** it is queued
- **THEN** it SHALL be refused, naming each of those threads with its id and title, and nothing SHALL be sent
- **AND** a `send-to` that touches only one of those threads SHALL still open its own thread as before

### Requirement: CHTHREAD-05 — A reply in the main channel stays there unless the work is long

Born from the 22/12 report ("you are opening threads everywhere"): every answer
to a message of the main channel opened a thread. It replaces the earlier rule
where each such reply got its own thread.

#### Scenario: A plain answer opens no thread
<!-- @covers CHTHREAD-05 -->
- **GIVEN** a message written in the main channel, unrelated to any open thread, whose turn started no background job
- **WHEN** it is answered, in text, voice or with a file
- **THEN** the answer SHALL stay in the channel and no thread SHALL be created

#### Scenario: Long work gets one thread on the message that asked for it
<!-- @covers CHTHREAD-05 -->
- **GIVEN** a message written in the main channel whose turn started a background job before answering
- **WHEN** it is answered
- **THEN** a thread SHALL be opened on that message, and the progress lines and the outcome of the job SHALL go to it

#### Scenario: Jobs registered after the reply share one thread
<!-- @covers CHTHREAD-05 -->
- **GIVEN** a reply left in the channel, and jobs of that turn registered afterwards
- **WHEN** they post their lines and outcomes, or the turn writes again
- **THEN** all of them SHALL go to one thread and no second thread SHALL be created
