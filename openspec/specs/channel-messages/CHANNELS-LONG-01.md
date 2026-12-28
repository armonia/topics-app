### Requirement: CHANNELS-LONG-01 — A long turn is answered once, its cut is timed from the cut, and it does not outlive its estimate in silence

A message that joined a turn in flight and got its answer there, as a send of
that turn to the same chat after the message arrived, SHALL NOT be asked again
when its own row is run, and the reliability measure SHALL count that send as
its answer. A turn cut by a restart of Topics and seen late SHALL be timed from
Topics' restart notice: once the restart grace has passed since the cut, it
SHALL wait at most a fifth of the grace more before the chat is told. A turn
still working past the estimate it gave the chat, with nothing said since,
SHALL say so once for that estimate.

#### Scenario: the turn in flight already answered the joined message
- **GIVEN** a message joined into a running turn, and a send of that turn to the chat after it
- **WHEN** the message's own row runs and reads that turn's NO_REPLY
- **THEN** nothing is asked again and no second answer leaves

#### Scenario: the cut is seen after the grace has passed
- **GIVEN** a cut turn whose restart notice is older than the restart grace, with no resume by Topics
- **WHEN** the channels service sees the cut
- **THEN** the chat is told within a fifth of the grace, not after a whole new one

#### Scenario: the work passes its estimate
- **GIVEN** a running turn that told the chat an estimate and nothing after it
- **WHEN** the estimate runs out
- **THEN** one line says the estimate has passed and the work goes on, and it is not repeated
