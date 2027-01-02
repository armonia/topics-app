### Requirement: CHTHREAD-05 — A reply in the main channel stays there unless the work is long

Born from the 22/12 report ("you are opening threads everywhere"): every answer
to a message of the main channel opened a thread. It replaces the earlier rule
where each such reply got its own thread. From the 30/12 report ("you have many
threads open") a new thread is born only from a progress line of a background
job, the first of which goes out at fifteen minutes, or from an explicit
`--title` or `--card`.

#### Scenario: A plain answer opens no thread
<!-- @covers CHTHREAD-05 -->
- **GIVEN** a message written in the main channel, unrelated to any open thread, whose turn has no job with a thread
- **WHEN** it is answered, in text, voice or with a file
- **THEN** the answer SHALL stay in the channel and no thread SHALL be created

#### Scenario: Long work gets one thread on the message that asked for it
<!-- @covers CHTHREAD-05 -->
- **GIVEN** a message written in the main channel whose turn started a background job
- **WHEN** the job posts its first progress line
- **THEN** a thread named after the job SHALL be opened on that message, and the later lines, the outcome and the later answers of the turn SHALL go to it
- **AND** the start line of the job and an answer given before that SHALL stay in the channel

#### Scenario: Jobs registered after the reply share one thread
<!-- @covers CHTHREAD-05 -->
- **GIVEN** a reply left in the channel, and jobs of that turn registered afterwards
- **WHEN** they post their progress lines and outcomes, or the turn writes again
- **THEN** all of them that follow the first progress line SHALL go to one thread and no second thread SHALL be created

#### Scenario: Nothing else opens a thread
<!-- @covers CHTHREAD-05 -->
- **GIVEN** a cron round, a send from outside a turn, a turn writing to another chat or a job outcome whose work has no thread
- **WHEN** it is sent with no explicit thread, title or card
- **THEN** it SHALL be delivered in the channel and no thread SHALL be created
- **AND** when its work already has a thread it SHALL go into that one
