### Requirement: KANBAN-REVIEW-PREVIEW-BOOT-01 — A card left in review without a preview has one again after a boot

Once after each boot the server SHALL go over the cards in review: one with no preview SHALL get it as on its entry into review (the evidence attached to it first, else its delivery sheet), a delivery sheet SHALL be drawn again with the numbers of today, and an automatic shot identical to an older one of another card SHALL give way to the sheet. A server in quiet mode SHALL NOT do it.

#### Scenario: a card that lost its preview while it waited
- **GIVEN** a card in review with no preview
- **WHEN** the server boots
- **THEN** the card SHALL have a preview again, with no change of column

> Tests: `native/server-app/src/wire/landing/tests/standing.rs`.
