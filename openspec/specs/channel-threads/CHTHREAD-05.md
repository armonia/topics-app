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
