### Requirement: CHANNELS-LONG-01 — A long turn is answered once, its cut is timed from the cut, and it does not outlive its estimate in silence

A message that joined a turn in flight SHALL NOT be asked again when its own
row is run if a send of that turn to the same chat, after the message arrived,
quotes it (a `>` line or a quoted span carrying its text): no outbound channel
has a native reply. Any other send does not spare the extra round, whatever it
says: the round SHALL show what already left and the agent MAY close it with
NO_REPLY, which makes those sends the answer. The reliability measure SHALL
count that answer, and SHALL NOT count a send that left before a joined message
arrived.
A message that joined a turn and went back to the queue SHALL NOT get that
turn's final text a second time: the second copy is dropped only when the
message is read back into the answer of the turn it had joined and that answer
was taken by the channel. In any other case, a failed or unknown delivery or an
edit of a message already in the chat included, it SHALL leave. A final text
that leaves counts as the answer to every message the turn had read: the
service does not check that it speaks of each of them.
A turn cut by a restart of Topics and seen late SHALL be timed from
Topics' restart notice: once the restart grace has passed since the cut, it
SHALL wait at most a fifth of the grace more before the chat is told. A turn
still working past the estimate of its work that it gave its own chat, with
nothing said there since, SHALL say so once for that estimate, and only in the
owner's direct chat.

#### Scenario: a send quotes the joined message
- **GIVEN** a message joined into a running turn, and after it a send of that turn that quotes it
- **WHEN** the message's own row runs and reads that turn's NO_REPLY
- **THEN** nothing is asked again and no second answer leaves

#### Scenario: a send does not quote it
- **GIVEN** a message joined into a running turn, and after it a send of that turn that does not quote it
- **WHEN** the message's own row runs and reads that turn's NO_REPLY
- **THEN** the extra round runs, shows that send, and may close with NO_REPLY

#### Scenario: the cut is seen after the grace has passed
- **GIVEN** a cut turn whose restart notice is older than the restart grace, with no resume by Topics
- **WHEN** the channels service sees the cut
- **THEN** the chat is told within a fifth of the grace, not after a whole new one

#### Scenario: the work passes its estimate
- **GIVEN** a running turn that told the chat an estimate and nothing after it
- **WHEN** the estimate runs out
- **THEN** one line says the estimate has passed and the work goes on, and it is not repeated

#### Scenario: two turns close with the same words
- **GIVEN** a message run by Topics as a turn of its own beside another turn
- **WHEN** both end with the same final text
- **THEN** both texts leave

#### Scenario: the first copy did not get out
- **GIVEN** a message that joined a turn, went back to the queue and read that turn's answer
- **WHEN** the delivery of that answer failed
- **THEN** the answer leaves again
