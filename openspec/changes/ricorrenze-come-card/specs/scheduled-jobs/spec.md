## ADDED Requirements

### Requirement: SCHED-10 — A recurring agent job is born as a card
A `card` action MAY carry a `prompt`, a `model` and an `agentId`. When it carries a `prompt`, each occurrence SHALL create a card on the job's board whose description is the prompt and whose model is the job's model, so the work has a thread, a delivery, a review and a cost like every other card. A `card` action without a prompt SHALL behave as before.

#### Scenario: An occurrence of a recurring agent card
- **WHEN** a card job with a prompt and a model reaches its occurrence
- **THEN** a card exists on its board with that prompt as description and that model, linked to the run

### Requirement: SCHED-11 — A report closes itself, a question goes to review
A card born from a recurring agent job that an agent moves to review SHALL be closed `done` by the system, with the delivery summary as its proof, when it carries no question for a person (no `human_ask` written by the agent and no question in the thread) and no code delivery. With a question, a decision or code it SHALL stay in review. Any other card SHALL be unaffected.

#### Scenario: A report without a question
- **WHEN** the agent of a recurring agent card delivers to review with a summary and no question
- **THEN** the card is `done`, closed by the system, and it is not in review

#### Scenario: A report with a question
- **WHEN** the agent of a recurring agent card delivers to review with a `human_ask`
- **THEN** the card stays in review

### Requirement: SCHED-12 — An agent job becomes a card job only on a confirmed board
An existing `agent` job SHALL be converted to a `card` job only when a person names the destination board, and the conversion SHALL keep the same job, its prompt, its model, its recipients (`deliver`) and its run history. Without a board, or with a board that does not exist, it SHALL be refused and nothing changes. A `command` job SHALL NOT be converted.

#### Scenario: Conversion keeps prompt, model, recipients and history
- **WHEN** a person converts an agent job naming an existing board
- **THEN** the job keeps its id, schedule, delivery and runs, and its action is a card with the same prompt and model on that board

#### Scenario: No confirmed board
- **WHEN** a conversion is asked without a board, or with a board that does not exist
- **THEN** it is refused and the job is unchanged
