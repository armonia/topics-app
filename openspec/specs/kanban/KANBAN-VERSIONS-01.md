### Requirement: KANBAN-VERSIONS-01 — Versions and triage are handled from the screen

A version is an open goal of the Plan (KANBAN-GOAL-CARD-01). Its panel SHALL date it, close it, reopen it and move a card to another open version of the same project; a closed version SHALL be listed with the finished ones and SHALL hide no card. Only a card that really waits for a person SHALL leave its version: a note the board wrote about its own machinery, or a review that only waits for CI, landing or another card, SHALL stay inside, counted and listed as a technical wait, and so SHALL a queued or parked card that waits for another card or for a time. A version made only of cards with no area SHALL be dated, closed and reopened like the others. A card that changes board SHALL leave the versions of the old one, its sub-cards included, and a pending choice about it SHALL be closed. A version reopened by a person SHALL be open for the triage too. The triage SHALL read what each open version holds and which one the newest cards go in, so a card about work the board already does goes in a version even when the version's name says nothing of its subject. The cards already open when the triage is switched on SHALL only receive proposals, which wait for a person in later rounds too. The filter row SHALL count the open root cards in no version, over the projects that use versions, and a tap SHALL show only those. On the board of every project a card SHALL say its version; a card of a project without versions SHALL say nothing. The open card SHALL change what comes before and after it, and SHALL say a wait once. Where the server has triage (`shared/triage.ts`), its proposals SHALL be one list, each with its reason and accept, correct and refuse, an applied one with undo, and the board settings SHALL set apply, propose or off for each kind.

#### Scenario: a technical wait
- **GIVEN** a version with a card in review whose question is the board's own landing note, and one with a question for a person
- **THEN** only the second SHALL stay in its column, and the version card SHALL show one technical wait and one waiting for you

#### Scenario: an accepted proposal
- **WHEN** a proposal to put a card in a version is accepted
- **THEN** the card SHALL move and the row SHALL stay, saying it was applied, with undo

#### Scenario: a version whose name says nothing
- **GIVEN** two open versions named by a number, one with more open cards, the other with most of the newest ones
- **WHEN** the triage asks where a new card belongs
- **THEN** the question SHALL carry the titles of the open cards of each version and name the one of the newest cards as the current one

#### Scenario: the first switch-on
- **GIVEN** cards already open on a board that applies its choices
- **WHEN** the triage reads them for the first time
- **THEN** no card SHALL move, and each choice SHALL be a proposal

> Tests: `client/src/components/Board/goals.test.ts`, `tests/e2e/board-versions.spec.ts`, `server/routes/plan-big-card.test.ts`, `server/services/tasks.test.ts`, `native/server-tasks/src/service/write_tests.rs`, `native/server-tasks/src/service/triage/tests.rs`, `server/db/triage-backfill.test.ts`, `tests/contract/triage.test.ts`, `tests/contract/slices/s18-board-move.ts`.
