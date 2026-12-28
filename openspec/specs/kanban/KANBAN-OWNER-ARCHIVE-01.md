### Requirement: KANBAN-OWNER-ARCHIVE-01 — An archive does not ask for the owner's words yet

The rule that made an agent quote the owner before archiving what they asked for was withdrawn before it was in force: with the Rust server the backlog triage would have archived such a card without the check. Until both servers carry it, archiving or merging a card SHALL follow the archive rules of the board alone, and neither server SHALL answer `archive_needs_owner_quote`.

#### Scenario: an agent archives a card that descends from a request of the owner
- **WHEN** an agent archives an unfinished card with no open children and nobody waiting for it, with no note
- **THEN** the card SHALL be archived, with no quote asked

> Tests: `server/routes/tasks.archive-live-dependent.test.ts`.
