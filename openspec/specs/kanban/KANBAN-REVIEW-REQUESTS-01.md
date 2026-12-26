### Requirement: KANBAN-REVIEW-REQUESTS-01 — The scheduled review answers every request of the card, one by one

The prompt of the scheduled review SHALL ask for one line per explicit request of the card, each marked done, not done or discarded with its proof, instead of an overall judgement. An alternative the card allows ("oppure") SHALL count as done. A request done that misses only a secondary proof SHALL count as done, with a minor note. The delivery SHALL be sent back only for an explicit request of the card, or of a person in the thread, that is not done; a motivation asked for and absent; a waiting state with no proof of the way out; or a defect the prompt already held as blocking. Anything else SHALL be listed last as minor and SHALL NOT by itself send the delivery back. When the card asks for a choice to be motivated and the reason is in none of the delivery, the pull request body or the card's thread, the delivery SHALL be sent back. When the delivery adds a waiting or blocked state the person sees, the review SHALL name the test that proves the way out of it, and SHALL send the delivery back when there is none. The body of the pull request SHALL be given to the reviewer as fenced data; a body that could not be read SHALL NOT by itself send the delivery back. The answer stays one JSON object with the same keys: the list travels inside `note` or `why` and SHALL be kept up to 4000 characters.

#### Scenario: a choice the card asked to motivate
- **GIVEN** a card that says "decide and write it in the PR" and a pull request with an empty body, with no reason in the thread
- **WHEN** the scheduled review builds its prompt
- **THEN** the prompt SHALL carry the empty PR body and the rule that sends the delivery back

#### Scenario: the pull request cannot be read
- **GIVEN** a delivery whose pull request body cannot be read
- **THEN** the prompt SHALL say it was not read and SHALL ask for no send-back on that ground alone

#### Scenario: a detail the card never asked
- **GIVEN** a delivery that does every request and carries a detail to tidy that no request names
- **THEN** the prompt SHALL ask for it as a minor line and no send-back on that ground alone

A send-back written by this reviewer SHALL stand on the same commit only while the pull request body is unchanged and the agent has written nothing since; otherwise the reviewer SHALL be asked again. The cap of three send-backs is unchanged.

#### Scenario: the reason written in the PR, no new commit
- **GIVEN** a commit sent back by the reviewer and delivered again
- **WHEN** the pull request body changed
- **THEN** the reviewer SHALL be asked again
- **AND** with the same body and no new word of the agent the delivery SHALL be sent back without asking

#### Scenario: a long list
- **GIVEN** a verdict whose `why` lists many requests over several lines
- **THEN** the whole list SHALL be read and recorded

> Written in the Rust server only (change `server-on-rust`). Tests: `native/server-metering/parity_review.test.ts`, `native/server-metering/src/review/tests.rs`, `native/server-landing/src/flow/tests.rs`.
