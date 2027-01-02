### Requirement: PERF-IDLE-READS-01 — A periodic round does not read again what has not changed

A round that repeats by itself SHALL NOT pay, at every turn, for things that
did not change since the one before: the size of a folder that stays, the
verdict on a branch whose commits are the same, the date of a transcript nobody
writes, the whole table of cards to find one of them, the certificate authorities of
the system to call the server itself, the text of an open turn where nobody waits, a
pattern already compiled. The cap on the checkouts SHALL NOT judge again what the
collector judged less than one of its rounds before.

Measured on 31/12/2026 and 1/1/2027, on a server with some twenty chats at
work: these rounds were 15% of the processor time at rest, and, falling
together, most of the bursts above one core.

#### Scenario: a folder that stays
- **GIVEN** a finished session whose folder the cleanup keeps
- **WHEN** a round passes
- **THEN** the folder is not measured

#### Scenario: a branch that holds more than its pull request
- **GIVEN** a branch found different from its merged pull request
- **WHEN** the server restarts and the cleanup passes again within seven days
- **THEN** the branch is not judged again, unless it has a new commit or a newer pull request

#### Scenario: a transcript nobody writes
- **GIVEN** a transcript untouched for longer than the window of the census
- **WHEN** two censuses pass within a minute
- **THEN** its date is asked once; a census asked to be fresh asks it again

#### Scenario: the card of a request
- **WHEN** a request about a card is counted
- **THEN** the card is found by its key, also from the start of its id

#### Scenario: a card with nothing delivered
- **GIVEN** a closed card with a delivery branch and no commit, never found outside main
- **WHEN** the landing audit passes
- **THEN** the card is not read

#### Scenario: boards with no card
- **WHEN** several boards with no card are asked within half a minute
- **THEN** the disk is scanned for their old names once

#### Scenario: a request of the server to itself
- **WHEN** a tool of a chat calls the server on its own machine
- **THEN** no certificate authority is read

#### Scenario: the preview of a running child
- **GIVEN** a child chat of three thousand messages
- **WHEN** the strip under its parent asks what it is doing
- **THEN** its last answer is found without reading the chat

#### Scenario: a pass over the cards
- **WHEN** a pass asks the name of the machine for each card
- **THEN** it is asked to the system once a minute at most

#### Scenario: a project over its cap for good
- **GIVEN** a project with more checkouts than its cap, all of them kept for a reason
- **WHEN** a checkout is born, or a round of the collector ends
- **THEN** none of those just judged is judged again; half an hour later they are

#### Scenario: the list of the open turns
- **GIVEN** an open turn with megabytes of output where nobody waits
- **WHEN** a window asks for the list twice, and the turn has written nothing in between
- **THEN** its text is read once; as soon as it writes, it is read again

#### Scenario: who still needs a checkout
- **WHEN** the collector asks which sub-agents, attempts and cards need a checkout
- **THEN** each of them is found by index, none by reading the whole table
