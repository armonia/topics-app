### Requirement: KANBAN-VERSION-COMMENTS-01 — A version has the conversation a card has

The panel of a version (KANBAN-VERSIONS-01) SHALL hold a conversation drawn with the bubbles and the composer of a card's thread, attachments included. A comment SHALL be kept with the version, a project and a title, so that a version made only of cards with no area has one too, and SHALL be signed by who wrote it as on a card. The comments SHALL follow a renamed version, SHALL stay while any branch of it is left, and SHALL go with a deleted one. An attachment outside the folders a card's attachment may come from SHALL be dropped. A version that is gone SHALL leave nothing to a later one with its title, however it went. An unsent comment SHALL follow a version renamed from its panel. A first read that fails SHALL be said as a read. A comment SHALL wake no agent and SHALL change no card. Both servers SHALL answer `GET` and `POST /api/plan/comments` alike.

#### Scenario: a comment survives a reload
- **GIVEN** the panel of a version, on a desktop or on a phone
- **WHEN** a person writes a comment and reloads the page
- **THEN** the comment SHALL still be in the conversation of that version

#### Scenario: a renamed version
- **GIVEN** a version with two groups and a comment
- **WHEN** it is renamed
- **THEN** the comment SHALL be read under the new name

#### Scenario: the last card leaves a version with no area
- **GIVEN** a version with no area held by one card, with a comment
- **WHEN** that card moves, is unlinked or changes board
- **THEN** a new version with that title SHALL start with an empty conversation

> Tests: `server/services/plan-version-comments.test.ts`, `tests/e2e/board-version-comments.spec.ts`, `tests/contract/slices/plan-big-cards.ts`, `native/server-system-around/parity_product.test.ts`, `native/server-system-around/src/product/tests.rs`, `native/server-tasks/src/service/write_tests.rs`, `native/server-tasks/src/service/triage/tests.rs`.
