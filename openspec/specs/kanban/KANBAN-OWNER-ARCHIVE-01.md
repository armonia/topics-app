### Requirement: KANBAN-OWNER-ARCHIVE-01 — An agent archives what the owner asked for only by quoting their words

A card descends from a request of the owner when its lineage holds at least one sentence of theirs. The lineage SHALL be the card, its parent, and the card that worked in the chat that opened it (the chat of its current run, its stable chat or one of its attempts), all the way up, each card once. The owner's sentences SHALL be: title and description of a card opened by a person; the «...» passages a description introduces with an owner's name; and, when the chat that opened a card is not the work session of a card, the messages the owner typed there before the card was born, never the rows a machine or an agent wrote.

An archive of such a card, not `done`, asked by anyone but a person from the interface SHALL be refused with `409 archive_needs_owner_quote` unless its note carries, between quotes, at least four words in a row of one of those sentences (case, spaces and punctuation do not count). The check SHALL cover every unfinished card the archive takes down, SHALL run before any effect (no agent cut, no child detached, no pull request closed), and the refusal SHALL say how to send the note, with an example from the request. The note travels as JSON `{"note"}` or `?note=` and, when the archive passes, SHALL be written as a comment on the card.

The merge of a card into another and the answer that archives the parked children SHALL follow the same rule, with `note` in their body. The backlog triage has no note, so it SHALL leave such a card in the backlog. A machine cause (another node's revocation) SHALL NOT be checked.

A card whose description names the owner of the board, by their whole name or their first name on word boundaries, is a request of the owner by itself, quoted or not: an archive of it asks for the quote. The names SHALL be read from the installation's owners, never written in code. A name that is not the owner's does not protect the card. A duplicate of such a card SHALL NOT be archived by a triage decision, even when a person sets that decision to apply: the triage only proposes it. A person who accepts that duplicate SHALL pass without a note.

#### Scenario: a sub-card archived with a note about something else
- **GIVEN** a card A whose description quotes the owner, and a card B with no quote opened by the chat that works A
- **WHEN** an agent archives B with the note «tab Area superata»
- **THEN** the answer SHALL be 409 `archive_needs_owner_quote` with an example of the owner's words, and B, its status and its agent SHALL be untouched

#### Scenario: the note quotes the request
- **WHEN** the agent archives B with a note that quotes four or more words of that request in a row
- **THEN** B SHALL be archived and the note SHALL be a comment on it

#### Scenario: who is not asked for a quote
- **WHEN** a person archives B from the interface, or an agent archives a card with no sentence of the owner in its lineage
- **THEN** the archive SHALL pass as before

> Tests: `server/routes/tasks.owner-request-archive.test.ts`, `server/services/backlog-triage.test.ts`, `native/server-tasks/src/service/owner_request_tests.rs`, `native/server-tasks/src/service/triage/tests.rs`.
