### Requirement: CHANNELS-LONG-01 — A long turn is answered once, its cut is timed from the cut, and it does not outlive its estimate in silence

A message that joined a turn in flight and got its answer there, as a send of
that turn to the same chat after the message arrived, SHALL NOT be asked again
when its own row is run, and the reliability measure SHALL count that send as
its answer. A send that only says to wait (an estimate, a delivery time, a work
announced, a holding phrase) is not an answer: in doubt the extra round runs.
A turn cut by a restart of Topics and seen late SHALL be timed from
Topics' restart notice: once the restart grace has passed since the cut, it
SHALL wait at most a fifth of the grace more before the chat is told. A turn
still working past the estimate of its work that it gave its own chat, with
nothing said there since, SHALL say so once for that estimate, and only in the
owner's direct chat.

#### Scenario: the turn in flight already answered the joined message
- **GIVEN** a message joined into a running turn, and a send of that turn to the chat after it
- **WHEN** the message's own row runs and reads that turn's NO_REPLY
- **THEN** nothing is asked again and no second answer leaves

#### Scenario: only a wait notice left
- **GIVEN** a message joined into a running turn, and after it only a send that says to wait
- **WHEN** the message's own row runs and reads that turn's NO_REPLY
- **THEN** the extra round runs

#### Scenario: the cut is seen after the grace has passed
- **GIVEN** a cut turn whose restart notice is older than the restart grace, with no resume by Topics
- **WHEN** the channels service sees the cut
- **THEN** the chat is told within a fifth of the grace, not after a whole new one

#### Scenario: the work passes its estimate
- **GIVEN** a running turn that told the chat an estimate and nothing after it
- **WHEN** the estimate runs out
- **THEN** one line says the estimate has passed and the work goes on, and it is not repeated
