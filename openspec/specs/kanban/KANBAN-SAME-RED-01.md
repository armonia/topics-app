### Requirement: KANBAN-SAME-RED-01 — A redelivery on the card's CI red is accepted only with a cure

When the card's last measured round has a red CI row and a delivery brings a new head, the delivery SHALL be refused before any command runs if no commit of the card's own (merges excluded) was made since that red. A commit of its own on a file named by the `(fail)` rows of the log SHALL let the round be measured as usual. A commit of its own on other files only SHALL be measured too, and SHALL pass only if every CI check that was red is green on the new head: a red, unmeasured or skipped row SHALL refuse it, also with the merge queue on. When the refused round has no red of its own, the card SHALL keep the earlier red.

#### Scenario: only a merge of main
- **GIVEN** a card whose last measure is a red CI row
- **WHEN** it is redelivered with no commit of its own since
- **THEN** the delivery SHALL be refused with the `(fail)` rows of the log, and no command SHALL run

#### Scenario: a commit on a file the log does not name, with a green CI
- **GIVEN** a card whose last measure is a red CI row
- **WHEN** it is redelivered with a commit on a file the log does not name and the CI of the new head is green
- **THEN** the card SHALL enter review

#### Scenario: the same commit without a green CI
- **GIVEN** the same card and commit
- **WHEN** the CI of the new head is red, unmeasured or skipped
- **THEN** the delivery SHALL be refused

> Tests: `server/routes/tasks.same-red-redelivery.test.ts`.
