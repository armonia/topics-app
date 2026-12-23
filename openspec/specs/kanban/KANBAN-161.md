### Requirement: KANBAN-161 — The drawer shows what changes, the rest sits under a closed «Details»

When a delivery summary carries the «what changes» heading, the drawer of a card in review or done SHALL show in view only that section, the preview media and the question, plus the decision line when there is something to decide. With a question open or a decision written the drawer SHALL also show the risk section without opening «Details». The question SHALL be on screen above the reply field as soon as the drawer opens, on a touch phone too. On a phone judging such a delivery the head SHALL be one row (workspace, delivery, more; node and model under «More»), so the risk can be read above the question, at open or by scrolling. The full delivery and the notes between agents SHALL sit under «Details», closed, with no text cut: the database keeps the whole text and the gates read the same rows. The board card SHALL show only the change section. A delivery without that heading SHALL be shown whole.

#### Scenario: a card in review with five fields and agent notes
- **GIVEN** a card in review whose delivery has the five fields, plus a reviewer verdict, a progress note and a question
- **WHEN** the drawer opens
- **THEN** only the change line, the risk, the decision, the preview and the question SHALL be visible
- **AND** opening «Details» SHALL show every original text

#### Scenario: a touch phone
- **GIVEN** a 390x844 touch screen and a card in review with a question
- **WHEN** the drawer opens
- **THEN** the question SHALL be above the reply field
- **AND** the whole risk SHALL be readable above the question, at most after scrolling

#### Scenario: a decision written with no question open
- **GIVEN** a delivery with a risk and a decision, and no question
- **THEN** the risk SHALL be in view with the decision

#### Scenario: a delivery without the headings
- **GIVEN** a delivery that does not start its first section with the heading
- **THEN** it SHALL be shown whole

> Tests: `client/src/components/Board/DeliveryDigest.test.ts`, `server/routes/tasks.agent-note.test.ts`, `tests/e2e/board-delivery-details.spec.ts`.
