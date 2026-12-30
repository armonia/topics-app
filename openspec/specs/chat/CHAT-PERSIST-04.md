### Requirement: CHAT-PERSIST-04 — Messages that arrive together stay in one line

A message appended to a chat SHALL take its place (parent and order) and be
written in one transaction that holds the write lock from its first read, on
both servers and for every writer: a person's message, the row of an answer, a
notice of the server, an imported turn. Two messages SHALL become versions of
each other («1/2») only when one is an edit or a regeneration of the other, and
then their branch numbers SHALL differ. Nothing that waits (another lock, git,
the network) SHALL run while the write lock is held, and a chat SHALL be read
once before the lock is taken, so that under it its rows are already in memory.

From 27/12/2026 the Rust server read the place first and wrote the row later:
messages delivered in the same instant hung from the same parent with the same
number. Both stayed on screen, each marked «1/2» with arrows that led nowhere,
and their order could change.

#### Scenario: twenty messages in the same instant
- **GIVEN** a chat, and twenty appends from different connections released together
- **THEN** each message hangs from the one before it, every order is different, and no write is refused because the database is busy

#### Scenario: a long chat nobody has opened
- **GIVEN** a chat whose rows are not in memory
- **WHEN** a message is appended to it
- **THEN** its rows are read before the write lock is taken, and the other writers do not wait for that read

#### Scenario: a turn taken back twice
- **GIVEN** two reattaches of the same chat in the same instant
- **THEN** they share one open row

#### Scenario: edits and regenerations are still versions
- **GIVEN** several edits or regenerations under the same message in the same instant
- **THEN** each one has a branch number of its own and stays reachable through the arrows
