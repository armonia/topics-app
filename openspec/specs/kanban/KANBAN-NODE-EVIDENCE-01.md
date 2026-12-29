### Requirement: KANBAN-NODE-EVIDENCE-01 — A node delivery green on GitHub enters review with the pictures of its own commit

When the CI of a node delivery is already green and the card goes to review with no check run here, the pictures and clips of the CI run of the delivered commit SHALL be brought onto the card before the review starts. A failure to bring them SHALL NOT hold the card back.

#### Scenario: a card delivered again on a newer commit
- **GIVEN** a node card whose preview is a CI shot of an earlier commit, delivered again on a commit whose CI is green
- **WHEN** the delivery is measured before review
- **THEN** the pictures of the delivered commit SHALL be attached to the card once, before it enters review

> Born on 29/12/2026 (card 7007b791): delivered again on a green CI, the card kept the shot of the earlier commit.
> Tests: `server/services/node-delivery-meter.test.ts`, `native/server-landing/src/github/node_delivery_meter_ci_tests.rs`.
