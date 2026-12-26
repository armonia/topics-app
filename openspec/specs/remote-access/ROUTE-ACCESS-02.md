### Requirement: ROUTE-ACCESS-02 — A write on a reference that does not exist is refused

A route that writes for a chat key, a message, a card, a checkpoint or a memory card named by the request SHALL refuse a reference nothing answers to, and SHALL write nothing for it.

#### Scenario: a share of a card that does not exist
- **GIVEN** a share link asked for a card id no card has
- **THEN** the answer SHALL be 404 and no row SHALL be written

> Tests: `tests/integration/route-references.test.ts`.
