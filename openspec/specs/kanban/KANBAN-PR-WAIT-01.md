### Requirement: KANBAN-PR-WAIT-01 — A card can wait for a pull request, and the dispatcher reads it

A card SHALL be able to name a pull request of its project's repository (`blocked_by_pr`, set by a person or an agent; `null` or 0 removes it). While it is named, the dispatcher SHALL NOT start or resume the card, and the card in `todo` SHALL say which pull request it waits for. This holds for the first start and for a card sent back from review, by verdict or by comment. The dispatcher SHALL read the pull request at each pass, at most once a minute per pull request. Merged: the wait ends and the card is eligible again. Closed without merge, with a comment of a repository maintainer naming the pull request that collected it: the wait moves to that one. Closed otherwise, or unknown to the repository: the wait ends and a queued card goes to review asking a person. A read that fails SHALL keep the wait.

#### Scenario: open
- **GIVEN** a `todo` card that names an open pull request
- **THEN** it SHALL NOT start and SHALL show the pull request it waits for

#### Scenario: a named wait is not a still card
- **GIVEN** a `todo` card held for an open pull request
- **WHEN** the check of still cards runs
- **THEN** it SHALL leave the card where it is, with no note on its thread

#### Scenario: merged
- **WHEN** that pull request is merged
- **THEN** the card SHALL start at the next pass

#### Scenario: closed without merge
- **WHEN** that pull request is closed, unmerged and collected nowhere
- **THEN** the card SHALL be in review with a question, with no wait left

#### Scenario: collected into another one
- **WHEN** that pull request is closed and a maintainer commented which one collected it
- **THEN** the card SHALL wait for that one

#### Scenario: sent back from review
- **GIVEN** a card in review, bound to a session, that names an open pull request
- **WHEN** it is rejected
- **THEN** the session SHALL NOT be resumed and the card SHALL wait in `todo`

> Tests: `server/services/task-dispatcher-pr-wait.test.ts`, `native/server-app/src/wire/tasks_api/card_pr_wait_tests.rs`.
