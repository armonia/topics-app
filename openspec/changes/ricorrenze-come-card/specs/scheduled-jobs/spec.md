## ADDED Requirements

### Requirement: SCHED-10 — A recurring agent job is born as a card
A `card` action MAY carry a `prompt` and a `model`. When it carries a `prompt`, each occurrence SHALL create a card on the job's board whose description is the prompt and whose model is the job's model, so the work has a thread, a delivery, a review and a cost like every other card. A `card` action without a prompt SHALL behave as before.

#### Scenario: An occurrence of a recurring agent card
- **WHEN** a card job with a prompt and a model reaches its occurrence
- **THEN** a card exists on its board with that prompt as description and that model, linked to the run

### Requirement: SCHED-11 — A report closes itself, a question goes to review
A card born from a recurring agent job that an agent moves to review SHALL be closed `done` by the system, with the delivery summary as its proof, when it carries no question for a person (no `human_ask` written by the agent and no question in the thread) and no code delivery. With a question, a decision or code it SHALL stay in review. Any other card SHALL be unaffected. The job's recipients (`deliver`) SHALL receive the card's delivery summary when the card is closed or in review (with the question, when there is one), and nothing while the card is still worked.

#### Scenario: A report without a question
- **WHEN** the agent of a recurring agent card delivers to review with a summary and no question
- **THEN** the card is `done`, closed by the system, and it is not in review

#### Scenario: The recipients get the report
- **WHEN** a recurring agent card with a delivery block is closed as a report
- **THEN** its delivery summary is sent once to the job's destination, and nothing was sent while it was worked

#### Scenario: A report with a question
- **WHEN** the agent of a recurring agent card delivers to review with a `human_ask`
- **THEN** the card stays in review

### Requirement: SCHED-12 — An agent job becomes a card job only on a confirmed board
An existing `agent` job SHALL be converted to a `card` job only when a person names the destination board, and the conversion SHALL keep the same job, its prompt, its model, its recipients (`deliver`) and its run history. Without a board, or with a board that does not exist, it SHALL be refused and nothing changes. A `command` job SHALL NOT be converted. An agent job that runs as a registry agent (`agentId`) SHALL keep that agent: the cards it makes run in that agent's workspace, with no worktree (SCHED-14). Only a verified person SHALL convert; an agent gets a refusal.

#### Scenario: Conversion keeps prompt, model, recipients and history
- **WHEN** a person converts an agent job naming an existing board
- **THEN** the job keeps its id, schedule, delivery and runs, and its action is a card with the same prompt and model on that board

#### Scenario: No confirmed board
- **WHEN** a conversion is asked without a board, or with a board that does not exist
- **THEN** it is refused and the job is unchanged

### Requirement: SCHED-13 — The Automations panel converts an agent job on a board the person picks
On an `agent` job that does not run as a registry agent, the Automations panel SHALL offer an action that asks for the destination board and converts the job only after the person confirms it. Afterwards the row SHALL show the job as a recurring card. Other jobs SHALL NOT offer the action.

#### Scenario: Converting from the panel
- **WHEN** a person picks a board on an agent job's row and confirms
- **THEN** the row shows the job as a recurring card and offers no further conversion

### Requirement: SCHED-14 — A card born from an agent job runs in that agent's workspace
A recurring card job that names a registry agent (`agentId`) SHALL make cards that carry that agent to the dispatch, and the dispatcher SHALL run such a card in the agent's own workspace with no worktree. A card whose agent is not in the registry SHALL be parked with its reason, never run in another folder.

#### Scenario: The card runs in the agent's workspace
- **WHEN** a card job with an `agentId` makes a card and the dispatcher launches it
- **THEN** the card's session works in that agent's workspace and no worktree is created

#### Scenario: Unknown agent
- **WHEN** the card names an agent the registry does not have
- **THEN** the card is parked blocked and nothing runs
